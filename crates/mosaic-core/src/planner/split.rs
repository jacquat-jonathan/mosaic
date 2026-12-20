//! "This and following events": a change to one occurrence of a recurring series and every later
//! one. It is stored the way RFC 5545 shapes it, as two series. The original ends (`UNTIL`) at its
//! last occurrence before the chosen one; an edit continues as a new, independent event with its
//! own id, so an export writes two `VEVENT`s with their own `UID`s.

use super::calendar::{
    Exceptions, applied_exception, event_in, find_occurrence, insert_event, retire_replacements,
    series_exceptions, update_event_in,
};
use super::recurrence::{ensure_occurs, expand, normalize_rule};
use super::service::PlannerService;
use super::{
    CreateEvent, PlannerEvent, PlannerStore, UpdateEvent, bump_store_revision, expect_revision,
    now, record_activity, sql_error,
};
use crate::error::{Error, Result};
use chrono::{DateTime, Days, NaiveDate, NaiveDateTime, NaiveTime, Utc};
use chrono_tz::Tz;
use rusqlite::{Transaction, params};

fn instant(start: &str) -> Result<DateTime<Utc>> {
    DateTime::parse_from_rfc3339(start)
        .map(|value| value.with_timezone(&Utc))
        .map_err(|_| Error::Invalid("invalid timed event start".into()))
}

fn all_day_start(start: &str) -> Result<NaiveDateTime> {
    NaiveDate::parse_from_str(start, "%Y-%m-%d")
        .map(|date| date.and_time(NaiveTime::MIN))
        .map_err(|_| Error::Invalid("invalid all-day event start".into()))
}

/// When an occurrence starts, to order the occurrences of one event: the instant of a timed one,
/// the date of an all-day one.
fn moment(event: &PlannerEvent, start: &str) -> Result<NaiveDateTime> {
    if event.all_day {
        all_day_start(start)
    } else {
        Ok(instant(start)?.naive_utc())
    }
}

/// An occurrence's start on its event's own clock (midnight for an all-day one).
fn wall(event: &PlannerEvent, start: &str) -> Result<NaiveDateTime> {
    if event.all_day {
        return all_day_start(start);
    }
    let zone: Tz = event
        .timezone
        .parse()
        .map_err(|_| Error::Invalid(format!("unknown IANA timezone {:?}", event.timezone)))?;
    Ok(instant(start)?.with_timezone(&zone).naive_local())
}

fn rule_part<'a>(rule: &'a str, name: &str) -> Option<&'a str> {
    rule.split(';')
        .filter_map(|part| part.split_once('='))
        .find_map(|(key, value)| (key == name).then_some(value))
}

/// Where an exception of the series being cut belongs.
enum Slot {
    /// An occurrence before the chosen one: it stays with the original.
    Earlier,
    /// No occurrence of the series, and nothing says it is on or after the chosen one: left alone.
    Stale,
    /// The chosen occurrence itself, a stale exception dated on or after it, or one that another
    /// exception of the same occurrence already overrides: it has nothing left to apply to.
    Dropped,
    /// An occurrence after the chosen one, starting at `start`.
    Later { start: String },
}

/// A recurring series and the occurrence a change cuts it at.
struct Cut {
    /// The series as it was stored.
    series: PlannerEvent,
    exceptions: Exceptions,
    /// The chosen occurrence's key.
    key: String,
    /// The chosen occurrence's start and the day it starts on, on the series' own clock.
    moment: NaiveDateTime,
    wall: NaiveDateTime,
    /// The last occurrence before the chosen one (key, start); `None` when it is the first.
    previous: Option<(String, String)>,
    /// Nothing of the series shows before the chosen occurrence: it is the first one, or every
    /// earlier one was cancelled. The change then covers the entire series.
    whole: bool,
}

impl Cut {
    fn at(
        tx: &Transaction<'_>,
        series_id: &str,
        expected_revision: i64,
        occurrence_key: &str,
    ) -> Result<Self> {
        expect_revision(tx, "events", series_id, expected_revision)?;
        let series = event_in(tx, series_id)?;
        // "This and following" changes the rule: refused also where only the times are fixed.
        super::sync_store::ensure_times_writable(tx, series_id)?;
        let found = if series.recurrence_rule.is_some() {
            find_occurrence(&series, occurrence_key)?
        } else {
            None
        };
        let Some((key, start, _)) = found else {
            return Err(Error::Invalid(
                "the requested occurrence does not belong to this series".into(),
            ));
        };
        let mut cut = Self {
            exceptions: series_exceptions(tx, series_id)?,
            key,
            moment: moment(&series, &start)?,
            wall: wall(&series, &start)?,
            previous: None,
            whole: true,
            series,
        };
        cut.previous = cut.last_before()?;
        cut.whole = cut.previous.is_none() || cut.every_earlier_one_is_cancelled();
        Ok(cut)
    }

    fn first_day(&self) -> Result<NaiveDate> {
        Ok(wall(&self.series, &self.series.start_value)?.date())
    }

    /// The occurrences (key, start) from `from` on that start before the chosen one, in order.
    fn earlier(&self, from: NaiveDate) -> Result<Vec<(String, String)>> {
        let mut found = Vec::new();
        for (key, start, _) in expand(&self.series, from, self.wall.date())? {
            let at = moment(&self.series, &start)?;
            if at < self.moment {
                found.push((at, key, start));
            }
        }
        found.sort();
        Ok(found
            .into_iter()
            .map(|(_, key, start)| (key, start))
            .collect())
    }

    /// Looks back from the chosen occurrence in growing windows, so a series that began decades
    /// ago isn't expanded from its start to find the occurrence just before.
    fn last_before(&self) -> Result<Option<(String, String)>> {
        let first = self.first_day()?;
        for days in [7, 62, 400, 3_700, u64::MAX] {
            let from = self
                .wall
                .date()
                .checked_sub_days(Days::new(days))
                .map_or(first, |from| from.max(first));
            if let Some(last) = self.earlier(from)?.pop() {
                return Ok(Some(last));
            }
            if from == first {
                break;
            }
        }
        Ok(None)
    }

    fn every_earlier_one_is_cancelled(&self) -> bool {
        if !self
            .exceptions
            .values()
            .any(|(action, _)| action == "cancelled")
        {
            return false;
        }
        // A series too long to expand has more occurrences than it has cancellations.
        let Ok(earlier) = self.first_day().and_then(|first| self.earlier(first)) else {
            return false;
        };
        earlier.iter().all(|(key, start)| {
            applied_exception(&self.exceptions, start, key)
                .is_some_and(|applied| self.exceptions[applied].0 == "cancelled")
        })
    }

    fn slot(&self, key: &str) -> Slot {
        if let Ok(Some((own_key, start, _))) = find_occurrence(&self.series, key) {
            let Ok(at) = moment(&self.series, &start) else {
                return Slot::Stale;
            };
            return if at < self.moment {
                Slot::Earlier
            } else if at == self.moment
                || applied_exception(&self.exceptions, &start, &own_key) != Some(key)
            {
                Slot::Dropped
            } else {
                Slot::Later { start }
            };
        }
        let on_or_after = if let Ok(date) = NaiveDate::parse_from_str(key, "%Y-%m-%d") {
            date >= self.wall.date()
        } else {
            !self.series.all_day && instant(key).is_ok_and(|at| at.naive_utc() >= self.moment)
        };
        if on_or_after {
            Slot::Dropped
        } else {
            Slot::Stale
        }
    }

    /// The series' rule ending at its last occurrence before the chosen one. `UNTIL` replaces any
    /// `COUNT` (a rule has one or the other): the planner's inclusive local date when that
    /// occurrence is on an earlier day (an export writes it as a DATE for an all-day series and a
    /// UTC date-time for a timed one), or its UTC instant when a rule repeats within the day.
    fn truncated_rule(&self) -> Result<String> {
        let cannot = || Error::Invalid("this series cannot be split at that occurrence".into());
        let (previous_key, previous_start) = self.previous.as_ref().ok_or_else(cannot)?;
        let last_day = match NaiveDate::parse_from_str(previous_key, "%Y-%m-%d") {
            Ok(day) => day,
            Err(_) => wall(&self.series, previous_start)?.date(),
        };
        let until = if last_day < self.wall.date() {
            format!("UNTIL={}", last_day.format("%Y%m%d"))
        } else if self.series.all_day {
            return Err(cannot());
        } else {
            format!(
                "UNTIL={}",
                instant(previous_start)?.format("%Y%m%dT%H%M%SZ")
            )
        };
        let rule = self.series.recurrence_rule.as_deref().unwrap_or_default();
        let mut parts = rule
            .split(';')
            .filter(|part| !part.starts_with("COUNT=") && !part.starts_with("UNTIL="))
            .collect::<Vec<_>>();
        parts.push(&until);
        let rule = normalize_rule(Some(parts.join(";")))?.ok_or_else(cannot)?;
        ensure_occurs(
            self.series.all_day,
            &self.series.start_value,
            &self.series.timezone,
            &rule,
        )?;
        Ok(rule)
    }

    /// The rule the events from the chosen occurrence on repeat by. A `COUNT` equal to the series'
    /// own is that count carried over, counted from the series' start: what is left of it. Any
    /// other rule is taken as written, counted from the chosen occurrence.
    fn continued_rule(&self, rule: Option<String>) -> Result<Option<String>> {
        let Some(rule) = normalize_rule(rule)? else {
            return Ok(None);
        };
        let own = self.series.recurrence_rule.as_deref().unwrap_or_default();
        let (Some(given), Some(total)) = (rule_part(&rule, "COUNT"), rule_part(own, "COUNT"))
        else {
            return Ok(Some(rule));
        };
        if given != total || self.previous.is_none() {
            return Ok(Some(rule));
        }
        let before = self.earlier(self.first_day()?)?.len();
        let left = total
            .parse::<usize>()
            .ok()
            .and_then(|total| total.checked_sub(before))
            .filter(|left| *left > 0)
            .ok_or_else(|| {
                Error::Invalid("the series has no occurrence left from that one on".into())
            })?;
        Ok(Some(
            rule.split(';')
                .map(|part| {
                    if part.starts_with("COUNT=") {
                        format!("COUNT={left}")
                    } else {
                        part.to_string()
                    }
                })
                .collect::<Vec<_>>()
                .join(";"),
        ))
    }

    /// The key, in `continued`, of the occurrence that takes the place of the series' occurrence
    /// starting at `start`: the one as far from `continued`'s start as that one was from the
    /// chosen occurrence. `None` when `continued`'s rule has no occurrence there.
    fn carried_key(&self, continued: &PlannerEvent, start: &str) -> Option<String> {
        continued.recurrence_rule.as_ref()?;
        let from = wall(&self.series, start).ok()?;
        let first = wall(continued, &continued.start_value).ok()?;
        let day = first
            .date()
            .checked_add_signed(from.date() - self.wall.date())?;
        let occurrences = expand(continued, day, day).ok()?;
        let on_the_day = day.to_string();
        // A rule that repeats within the day keys its occurrences by their start instead.
        let at = first.checked_add_signed(from - self.wall)?;
        occurrences
            .iter()
            .find(|(key, _, _)| *key == on_the_day)
            .or_else(|| {
                occurrences.iter().find(|(key, start, _)| {
                    key == start && wall(continued, start).is_ok_and(|found| found == at)
                })
            })
            .map(|(key, _, _)| key.clone())
    }

    /// Gives `continued` the series' cancelled and edited occurrences after the chosen one, each
    /// at the occurrence as far from its start as it was from the chosen one. `continued` is the
    /// new series, or this series itself once it was rewritten whole to start at the chosen
    /// occurrence. An exception of the chosen occurrence itself, and one whose place `continued`'s
    /// rule doesn't have, is removed; so is every earlier one when the series was rewritten whole,
    /// where nothing before its new start is left to cancel or replace. The replacements that
    /// leaves without an exception are for the caller to retire.
    fn carry_exceptions(
        &self,
        tx: &Transaction<'_>,
        continued: &PlannerEvent,
        at: &str,
    ) -> Result<()> {
        let series_id = self.series.id.as_str();
        let whole = continued.id == series_id;
        let mut carried = Vec::new();
        for (key, (action, replacement)) in &self.exceptions {
            let to = match self.slot(key) {
                Slot::Earlier | Slot::Stale if !whole => continue,
                Slot::Earlier | Slot::Stale | Slot::Dropped => None,
                Slot::Later { start } => self.carried_key(continued, &start),
            };
            delete_exception(tx, series_id, key)?;
            if let Some(to) = to {
                carried.push((to, action, replacement));
            }
        }
        // Every old key is gone before a new one is written: within one series, an exception
        // moved by a day would otherwise meet its neighbour's that has not moved yet.
        for (to, action, replacement) in carried {
            let moved = tx
                .execute(
                    "INSERT OR IGNORE INTO event_exceptions(series_id, occurrence_key, action,
                       replacement_event_id) VALUES (?1, ?2, ?3, ?4)",
                    params![continued.id, to, action, replacement],
                )
                .map_err(sql_error)?;
            if let (1, Some(replacement), false) = (moved, replacement, whole) {
                tx.execute(
                    "UPDATE events SET series_id = ?2, revision = revision + 1, updated_at = ?3
                     WHERE id = ?1 AND series_id = ?4",
                    params![replacement, continued.id, at, series_id],
                )
                .map_err(sql_error)?;
            }
        }
        Ok(())
    }

    /// Ends the original at its last occurrence before the chosen one and returns it as stored.
    fn truncate(&self, tx: &Transaction<'_>, at: &str) -> Result<PlannerEvent> {
        retire_replacements(tx, &self.series.id, at)?;
        tx.execute(
            "UPDATE events SET recurrence_rule = ?2, revision = revision + 1, updated_at = ?3
             WHERE id = ?1",
            params![self.series.id, self.truncated_rule()?, at],
        )
        .map_err(sql_error)?;
        event_in(tx, &self.series.id)
    }
}

fn delete_exception(tx: &Transaction<'_>, series_id: &str, key: &str) -> Result<()> {
    tx.execute(
        "DELETE FROM event_exceptions WHERE series_id = ?1 AND occurrence_key = ?2",
        params![series_id, key],
    )
    .map_err(sql_error)?;
    Ok(())
}

impl PlannerStore {
    /// Changes the occurrence `occurrence_key` of a recurring series and every later one to
    /// `input`, whose start, end and rule are the chosen occurrence's own from now on.
    ///
    /// The series keeps its earlier occurrences and ends at the last of them; `input` becomes a
    /// new event with its own id, which is returned. Cancelled and edited occurrences after the
    /// chosen one move to it, each to the occurrence as far from the new start as it was from the
    /// chosen one (an edited occurrence keeps its own details and times); one whose place the new
    /// rule doesn't have is dropped, as is an earlier edit of the chosen occurrence itself. When
    /// nothing of the series shows before the chosen occurrence, the whole series is updated in
    /// place instead and returned: it starts at the chosen occurrence, and its cancelled and edited
    /// occurrences move or are dropped by the same rule.
    pub fn replace_event_following(
        &mut self,
        series_id: &str,
        expected_revision: i64,
        occurrence_key: &str,
        mut input: CreateEvent,
    ) -> Result<PlannerEvent> {
        let tx = super::write_transaction(&mut self.conn)?;
        let cut = Cut::at(&tx, series_id, expected_revision, occurrence_key)?;
        input.recurrence_rule = cut.continued_rule(input.recurrence_rule.take())?;
        let at = now();
        if cut.whole {
            let (before, after) = update_event_in(
                &tx,
                series_id,
                UpdateEvent {
                    expected_revision,
                    title: input.title,
                    description: input.description,
                    location: input.location,
                    meeting_url: input.meeting_url,
                    participants: input.participants,
                    epic_id: input.epic_id,
                    color: input.color,
                    all_day: input.all_day,
                    start_value: input.start_value,
                    end_value: input.end_value,
                    timezone: input.timezone,
                    recurrence_rule: input.recurrence_rule,
                },
                &at,
            )?;
            // The series now starts at the chosen occurrence: its exceptions follow the same rule
            // as when a new series does.
            cut.carry_exceptions(&tx, &after, &at)?;
            retire_replacements(&tx, series_id, &at)?;
            record_activity(
                &tx,
                ("event", series_id),
                &at,
                "updated",
                "Updated event series",
                Some(&before),
                Some(&after),
            )?;
            bump_store_revision(&tx, &at)?;
            tx.commit().map_err(sql_error)?;
            return Ok(after);
        }
        let continued = insert_event(&tx, input, None, &at)?;
        // In a synced calendar the new series is created there too, next to the shortened one.
        super::sync_store::inherit_calendar(&tx, series_id, &continued, &at)?;
        cut.carry_exceptions(&tx, &continued, &at)?;
        tx.execute(
            "INSERT OR IGNORE INTO note_links(owner_kind, owner_id, path, heading, block_id)
             SELECT owner_kind, ?2, path, heading, block_id FROM note_links
             WHERE owner_kind = 'event' AND owner_id = ?1",
            params![series_id, continued.id],
        )
        .map_err(sql_error)?;
        let after = cut.truncate(&tx, &at)?;
        record_activity(
            &tx,
            ("event", series_id),
            &at,
            "following-replaced",
            &format!(
                "Edited occurrence {} and every later one, which continue as event {}",
                cut.key, continued.id
            ),
            Some(&cut.series),
            Some(&after),
        )?;
        bump_store_revision(&tx, &at)?;
        tx.commit().map_err(sql_error)?;
        Ok(continued)
    }

    /// Cancels the occurrence `occurrence_key` of a recurring series and every later one: the
    /// series ends at its last occurrence before it, and cancelled or edited occurrences from it
    /// on go with them. Returns the series. When nothing of the series shows before the chosen
    /// occurrence, the whole series is archived instead.
    pub fn cancel_event_following(
        &mut self,
        series_id: &str,
        expected_revision: i64,
        occurrence_key: &str,
    ) -> Result<PlannerEvent> {
        let tx = super::write_transaction(&mut self.conn)?;
        let cut = Cut::at(&tx, series_id, expected_revision, occurrence_key)?;
        if cut.whole {
            drop(tx);
            return self.archive_event(series_id, expected_revision);
        }
        let at = now();
        for key in cut.exceptions.keys() {
            if matches!(cut.slot(key), Slot::Dropped | Slot::Later { .. }) {
                delete_exception(&tx, series_id, key)?;
            }
        }
        let after = cut.truncate(&tx, &at)?;
        record_activity(
            &tx,
            ("event", series_id),
            &at,
            "following-cancelled",
            &format!("Cancelled occurrence {} and every later one", cut.key),
            Some(&cut.series),
            Some(&after),
        )?;
        bump_store_revision(&tx, &at)?;
        tx.commit().map_err(sql_error)?;
        Ok(after)
    }
}

impl PlannerService {
    pub fn replace_event_following(
        &self,
        series_id: &str,
        revision: i64,
        occurrence_key: &str,
        input: CreateEvent,
    ) -> Result<PlannerEvent> {
        self.write_store()?
            .replace_event_following(series_id, revision, occurrence_key, input)
    }

    pub fn cancel_event_following(
        &self,
        series_id: &str,
        revision: i64,
        occurrence_key: &str,
    ) -> Result<PlannerEvent> {
        self.write_store()?
            .cancel_event_following(series_id, revision, occurrence_key)
    }
}
