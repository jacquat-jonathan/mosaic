//! When a pass of an account runs. The engine does one pass when asked; deciding when to ask
//! is the app's part, and it is all here, without a thread, a clock or a network in it, so
//! every rule can be tested as a plain function.
//!
//! The rules:
//! - One pass per account at a time. A request that comes while one runs starts nothing; the
//!   running pass is followed by exactly one more, however many requests came.
//! - An account is due on the timer when it is running normally (or waits for something to be
//!   set up, which the engine retries, or waits for credentials only because its secret was not
//!   in the Keychain, which a pass looks for again without asking the server), the wait the
//!   engine set after a failure is over, and the last pass the app started for it is at least
//!   [`INTERVAL`] ago.
//! - A change made in Mosaic is sent by a pass of its account a few seconds after the last
//!   change of its burst ([`DEBOUNCE`]) and at most [`DEBOUNCE_LIMIT`] after the first, under
//!   the same wait. The pass is for the vault that is open when that time comes.
//! - A pass that ends with something still to send right away (which the engine's own waits
//!   normally rule out) is not repeated at once: the wait before the next pass that a change
//!   starts doubles each time, up to [`INTERVAL`]. "Sync now" and the timer are not held back.
//! - A pass that was the first one of a calendar only brought its events in; one more follows
//!   at once, to send what was put into the calendar in Mosaic meanwhile.
//! - A dry run, a new password, a sign-in and a removal hold the account like a pass, and are
//!   refused while one runs. A hold is not a pass: it does not push the timer's next pass
//!   back, and a pass asked for during it is owed when it ends, also when it failed.
//! - "Sync now" is a person asking: the pass it starts (or the one it queues behind a running
//!   one) does not wait for the time Mosaic set itself after a failed pass. The engine still
//!   keeps a wait the server asked for. The timer and a change never skip either.
//! - With no account there is nothing to do, and nothing is done.

use chrono::{DateTime, Duration, Utc};
use mosaic_core::planner::{SyncAccount, SyncAccountStatus, SyncCalendar};
use std::collections::HashMap;

/// How long after the app started the first passes run.
pub(crate) const LAUNCH_DELAY: std::time::Duration = std::time::Duration::from_secs(20);
/// How often the timer looks for accounts that are due.
pub(crate) const TICK: std::time::Duration = std::time::Duration::from_secs(30);
/// The time between two passes of an account when nothing else asks for one.
pub(crate) const INTERVAL: Duration = Duration::minutes(15);
/// The first wait before sending is tried again for an account whose pass left something to
/// send right away.
const STUCK_WAIT: Duration = Duration::seconds(30);
/// How long Mosaic waits after a change before it sends it, so that a burst of edits is one pass.
pub(crate) const DEBOUNCE: std::time::Duration = std::time::Duration::from_secs(5);
/// The longest a change waits for a burst of edits to end before it is sent all the same.
pub(crate) const DEBOUNCE_LIMIT: std::time::Duration = std::time::Duration::from_secs(30);

/// A burst of changes made in Mosaic that waits to be sent: [`DEBOUNCE`] after its last change,
/// and no later than [`DEBOUNCE_LIMIT`] after its first, however long the edits go on.
#[derive(Debug, Default)]
pub(crate) struct Burst {
    /// When the burst's first and latest change were made, while it waits.
    changes: Option<(std::time::Instant, std::time::Instant)>,
}

impl Burst {
    /// A change was made at `now`. `true`: nothing was waiting, and the caller starts the wait.
    pub(crate) fn changed(&mut self, now: std::time::Instant) -> bool {
        let first = self.changes.map(|(first, _)| first);
        self.changes = Some((first.unwrap_or(now), now));
        first.is_none()
    }

    /// How much longer the burst waits at `now`. `None`: it is sent now, and forgotten; the
    /// next change starts a new one.
    pub(crate) fn wait(&mut self, now: std::time::Instant) -> Option<std::time::Duration> {
        let (first, last) = self.changes?;
        let at = (last + DEBOUNCE).min(first + DEBOUNCE_LIMIT);
        let left = at.saturating_duration_since(now);
        if left.is_zero() {
            self.changes = None;
            return None;
        }
        Some(left)
    }

    /// Nothing waits any more (the wait could not be started).
    pub(crate) fn forget(&mut self) {
        self.changes = None;
    }
}

#[derive(Debug, Default)]
struct Slot {
    running: bool,
    /// Asked for again while running.
    again: bool,
    /// When the app last started a pass for the account.
    started: Option<DateTime<Utc>>,
    /// How many passes in a row ended with the account still having something to send now.
    stuck: u32,
    /// No pass is started for a change made in Mosaic before this time.
    send_not_before: Option<DateTime<Utc>>,
    /// A person asked for a pass ("Sync now"): the next one that starts is theirs.
    person: bool,
}

/// What asking for a pass of an account did.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Asked {
    /// Nothing was running: the caller runs the pass now.
    Start,
    /// A pass is running: one more will follow it. The caller starts nothing.
    Queued,
}

/// Which accounts have a pass running or owed.
#[derive(Debug, Default)]
pub(crate) struct Scheduler {
    slots: HashMap<String, Slot>,
    /// See [`Scheduler::take_owed`].
    owed: Vec<String>,
}

impl Scheduler {
    /// Asks for a pass of `account` at `now`.
    pub(crate) fn request(&mut self, account: &str, now: DateTime<Utc>) -> Asked {
        let slot = self.slots.entry(account.to_string()).or_default();
        if slot.running {
            slot.again = true;
            return Asked::Queued;
        }
        slot.running = true;
        slot.started = Some(now);
        Asked::Start
    }

    /// [`Scheduler::request`] for a person who chose "Sync now": the next pass that starts for
    /// the account, this one or the one after the running one, does not wait for the time
    /// Mosaic set itself after a failed pass. It is still one pass at a time.
    pub(crate) fn request_by_person(&mut self, account: &str, now: DateTime<Utc>) -> Asked {
        self.slots.entry(account.to_string()).or_default().person = true;
        self.request(account, now)
    }

    /// A pass of `account` starts (or the one that was asked for is given up): whether a
    /// person asked for it. However often they asked, it is one pass.
    pub(crate) fn take_person(&mut self, account: &str) -> bool {
        self.slots
            .get_mut(account)
            .is_some_and(|slot| std::mem::take(&mut slot.person))
    }

    /// A pass of `account` ended at `now`. `true`: one more is to run at once, because one was
    /// asked for meanwhile or because `follow_up` says this pass left work a second one does.
    /// The account stays "running" then; otherwise it is free again.
    pub(crate) fn finished(&mut self, account: &str, follow_up: bool, now: DateTime<Utc>) -> bool {
        let Some(slot) = self.slots.get_mut(account) else {
            return false;
        };
        let more = slot.again || follow_up;
        slot.again = false;
        slot.running = more;
        if more {
            slot.started = Some(now);
        }
        more
    }

    /// Takes `account` for something that is not a pass and must not overlap one (a dry run,
    /// a new password, a sign-in, a removal). `false`: a pass or another hold has it. It is not
    /// a pass start: the timer's next pass of the account is not pushed back by it.
    pub(crate) fn hold(&mut self, account: &str) -> bool {
        let slot = self.slots.entry(account.to_string()).or_default();
        !std::mem::replace(&mut slot.running, true)
    }

    /// Ends whatever has `account` without a pass having ended: a hold, a pass that could not
    /// start, a pass that panicked. The account is free. A pass that was asked for meanwhile
    /// is not lost with it, whatever became of what held the account: it is owed
    /// ([`Scheduler::take_owed`]).
    pub(crate) fn free(&mut self, account: &str) {
        let Some(slot) = self.slots.get_mut(account) else {
            return;
        };
        slot.running = false;
        if std::mem::take(&mut slot.again) && !self.owed.iter().any(|id| id == account) {
            self.owed.push(account.to_string());
        }
    }

    /// The accounts a pass was asked for while something else held them. Whoever takes them
    /// asks for those passes.
    pub(crate) fn take_owed(&mut self) -> Vec<String> {
        std::mem::take(&mut self.owed)
    }

    pub(crate) fn running(&self, account: &str) -> bool {
        self.slots.get(account).is_some_and(|slot| slot.running)
    }

    /// Forgets an account that was removed.
    pub(crate) fn forget(&mut self, account: &str) {
        if !self.running(account) {
            self.slots.remove(account);
            self.owed.retain(|id| id != account);
        }
    }

    /// A pass of `account` ended at `now`; `unsent` says whether the account still has
    /// something to send right away. Normally it has not: what a pass could not send waits
    /// with a time of its own, or waits for the person. When it has all the same, sending is
    /// not tried again at once but after a wait that doubles each time, up to [`INTERVAL`], so
    /// that no state of an account makes Mosaic ask its server in a loop.
    pub(crate) fn sent(&mut self, account: &str, unsent: bool, now: DateTime<Utc>) {
        let slot = self.slots.entry(account.to_string()).or_default();
        if !unsent {
            slot.stuck = 0;
            slot.send_not_before = None;
            return;
        }
        slot.stuck = slot.stuck.saturating_add(1);
        let wait = STUCK_WAIT
            .checked_mul(1 << slot.stuck.saturating_sub(1).min(16))
            .unwrap_or(INTERVAL)
            .min(INTERVAL);
        slot.send_not_before = Some(now + wait);
    }

    /// Whether a change made in Mosaic starts a pass of `account` at `now`.
    pub(crate) fn may_send(&self, account: &str, now: DateTime<Utc>) -> bool {
        self.slots
            .get(account)
            .and_then(|slot| slot.send_not_before)
            .is_none_or(|not_before| now >= not_before)
    }

    /// Whether the engine would make a pass of `account` at `now` at all: it is not paused, not
    /// waiting for a new sign-in, and not inside the wait a failed pass set. An account that
    /// waits for credentials only because its secret was not in the Keychain is looked at too:
    /// such a pass reads the Keychain and asks nothing of the server until the secret is back.
    pub(crate) fn may_run(account: &SyncAccount, now: DateTime<Utc>) -> bool {
        (matches!(
            account.status,
            SyncAccountStatus::Active | SyncAccountStatus::NeedsSetup
        ) || mosaic_core::calendar_sync::waits_for_missing_secret(account))
            && !account
                .backoff_until
                .as_deref()
                .and_then(|until| DateTime::parse_from_rfc3339(until).ok())
                .is_some_and(|until| until > now)
    }

    /// Whether the timer starts a pass of `account` at `now`.
    pub(crate) fn due(&self, account: &SyncAccount, now: DateTime<Utc>) -> bool {
        let slot = self.slots.get(&account.id);
        Self::may_run(account, now)
            && !slot.is_some_and(|slot| slot.running)
            && slot
                .and_then(|slot| slot.started)
                .is_none_or(|started| now - started >= INTERVAL)
    }
}

/// Whether a pass was the first one of some calendar: it had never synced before, and has now.
/// Such a pass only pulled, so one more is owed for what waits to be sent.
pub(crate) fn first_pass_done(before: &[SyncCalendar], after: &[SyncCalendar]) -> bool {
    after.iter().any(|calendar| {
        calendar.enabled
            && calendar.last_sync_at.is_some()
            && before
                .iter()
                .any(|was| was.id == calendar.id && was.last_sync_at.is_none())
    })
}
