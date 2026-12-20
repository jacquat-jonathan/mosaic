import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Button, IconButton, Notice } from "../../design-system/components";
import { X } from "lucide-react";
import { useUi } from "../../state/ui";
import { useVault } from "../../state/vault";
import { DesignSystemScope } from "../DesignSystemScope";
import "./plannerEditor.css";
import { api } from "../../ipc/api";
import { calendarSync, type SyncEventView } from "../../ipc/calendarSync";
import type { SyncedCalendarChoice } from "./useCalendarSync";
import {
  errorMessage,
  isCoreError,
  type CreatePlannerEvent,
  type EventOccurrence,
  type PlannerEpic,
  type PlannerEvent,
} from "../../ipc/types";
import { formatCalendarDate, parseCalendarDate } from "./calendarModel";
import { fromZoned, toZoned, viewerZone } from "./zonedTime";
import { ActivityTimeline } from "./ActivityTimeline";
import { sessionGeneration } from "../../state/vaultSession";
import { t, tc } from "../../i18n";

type Repeat = "none" | "daily" | "weekdays" | "weekly" | "monthly" | "yearly" | "custom";
/** How much of a repeating event the editor changes: one occurrence, it and every later one, or all. */
type Scope = "occurrence" | "following" | "series";
/** A rule's parts in order, keys upper-cased. */
export function ruleParts(rule: string | null): [string, string][] {
  return (rule ?? "")
    .replace(/^RRULE:/i, "")
    .split(";")
    .filter(Boolean)
    .map((part) => {
      const [key, ...value] = part.split("=");
      return [key.toUpperCase(), value.join("=")];
    });
}
const BUILT_FREQUENCIES: Record<string, Repeat> = {
  DAILY: "daily",
  WEEKLY: "weekly",
  MONTHLY: "monthly",
  YEARLY: "yearly",
};
/** What the Repeat menu shows for a rule: one it can build, or "custom" for anything more. */
export function repeatFrom(rule: string | null): Repeat {
  const parts = ruleParts(rule);
  if (!parts.length) return "none";
  const get = (key: string) => parts.find(([name]) => name === key)?.[1];
  const freq = BUILT_FREQUENCIES[get("FREQ")?.toUpperCase() ?? ""];
  const weekdays = get("FREQ") === "WEEKLY" && get("BYDAY") === "MO,TU,WE,TH,FR";
  const other = parts.some(([key]) => !["FREQ", "INTERVAL", "UNTIL"].includes(key) && !(weekdays && key === "BYDAY"));
  if (!freq || other) return "custom";
  return weekdays ? "weekdays" : freq;
}
function untilFrom(rule: string | null) {
  const match = /UNTIL=(\d{4})(\d{2})(\d{2})/.exec(rule ?? "");
  return match ? `${match[1]}-${match[2]}-${match[3]}` : "";
}
function intervalFrom(rule: string | null) {
  return Number(/INTERVAL=(\d+)/.exec(rule ?? "")?.[1] ?? 1);
}
/**
 * The rule to save. A new Repeat choice builds a fresh rule; otherwise only the parts edited here
 * (Every, Repeat until) change and everything else in the rule (BYDAY, BYMONTHDAY, WKST, ...) stays.
 */
export function recurrence(
  repeat: Repeat,
  interval: number,
  until: string,
  previous: string | null = null,
  changed: { interval?: boolean; until?: boolean } = { interval: true, until: true },
) {
  if (repeat === "none") return null;
  if (previous && repeatFrom(previous) === repeat) {
    let parts = ruleParts(previous);
    const set = (key: string, value: string | null) => {
      parts = parts.filter(([name]) => name !== key);
      if (value !== null) parts.push([key, value]);
    };
    if (changed.interval) set("INTERVAL", interval > 1 ? String(interval) : null);
    if (changed.until) {
      set("UNTIL", until ? until.replaceAll("-", "") : null);
      // A rule ends by COUNT or by UNTIL, never both.
      if (until) set("COUNT", null);
    }
    return parts.map(([key, value]) => `${key}=${value}`).join(";");
  }
  const freq = { daily: "DAILY", weekdays: "WEEKLY", weekly: "WEEKLY", monthly: "MONTHLY", yearly: "YEARLY" }[
    repeat as Exclude<Repeat, "none" | "custom">
  ];
  if (!freq) return previous;
  const parts = [`FREQ=${freq}`];
  if (interval > 1) parts.push(`INTERVAL=${interval}`);
  if (repeat === "weekdays") parts.push("BYDAY=MO,TU,WE,TH,FR");
  if (until) parts.push(`UNTIL=${until.replaceAll("-", "")}`);
  return parts.join(";");
}
/** Why the event can't be saved as it stands, mirroring what the planner refuses. */
export function eventError(input: CreatePlannerEvent, repeating: boolean, interval: number): string | null {
  if (!input.title) return t("Enter a title.");
  if (!input.start_value || !input.end_value) return t("Enter a start and an end.");
  if (
    input.all_day ? input.end_value <= input.start_value : Date.parse(input.end_value) < Date.parse(input.start_value)
  )
    return input.all_day ? t("The last day can't be before the first.") : t("End must be after start.");
  if (repeating && !(Number.isInteger(interval) && interval >= 1 && interval <= 366))
    return t("Repeat every 1 to 366 periods.");
  return null;
}
function nextDay(value: string) {
  const date = new Date(`${value}T12:00:00`);
  date.setDate(date.getDate() + 1);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}
/** Fields show the viewer's clock, as the grid does; the event's own zone only drives recurrence. */
function localParts(value: string, allDay: boolean, fallbackTime: string) {
  if (allDay) return { day: value.slice(0, 10), time: fallbackTime };
  const zoned = toZoned(value, viewerZone());
  return { day: zoned.day, time: zoned.time };
}
function localInstant(day: string, time: string) {
  return day && time ? fromZoned(day, time, viewerZone()) : "";
}

function CalendarDateInput({
  value,
  onChange,
  disabled,
}: {
  value: string;
  onChange(value: string): void;
  disabled?: boolean;
}) {
  const [text, setText] = useState(() => formatCalendarDate(value));
  useEffect(() => setText(formatCalendarDate(value)), [value]);
  return (
    <input
      className="mds-input"
      type="text"
      disabled={disabled}
      inputMode="numeric"
      placeholder={tc("date format hint", "dd/mm/yyyy")}
      value={text}
      onChange={(event) => {
        const next = event.target.value;
        setText(next);
        const parsed = parseCalendarDate(next);
        if (parsed) onChange(parsed);
        else if (!next.trim()) onChange("");
      }}
      onBlur={() => {
        const parsed = parseCalendarDate(text);
        setText(parsed ? formatCalendarDate(parsed) : formatCalendarDate(value));
      }}
    />
  );
}

/** The editor's unsaved edits. */
export interface EventDraft {
  dirty(): boolean;
  /** True when there is nothing to lose, or once the person chose to discard the edits. */
  leave(): Promise<boolean>;
}

export function EventEditor({
  occurrence,
  series,
  epics,
  initialStart,
  initialEnd,
  initialAllDay = false,
  latest,
  calendars = [],
  sync = null,
  onClose,
  onDone,
  onDraft,
  onReload,
}: {
  occurrence: EventOccurrence | null;
  series: PlannerEvent | null;
  epics: PlannerEpic[];
  initialStart?: string;
  initialEnd?: string;
  initialAllDay?: boolean;
  /** The series as the calendar has it now, to notice a change made elsewhere. */
  latest?: PlannerEvent | null;
  /** The synced calendars of the connected calendar accounts; none when no account is connected. */
  calendars?: SyncedCalendarChoice[];
  /** What sync knows of this event, when it belongs to a synced calendar. */
  sync?: SyncEventView | null;
  onClose(): void;
  onDone(): void;
  /** Receives the editor's draft while it is open, and null when it closes. */
  onDraft?(draft: EventDraft | null): void;
  /** Opens this event again as it is now. */
  onReload?(): void;
}) {
  /** The vault activation this editor opened in: its changes are refused once another one is active. */
  const [generation] = useState(sessionGeneration);
  const root = useVault((state) => state.vault?.root),
    live = useRef(true),
    lock = useRef(false);
  const current = () => live.current && root === useVault.getState().vault?.root;
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  const scopeName = useId(),
    calendarHint = useId();
  const [scope, setScope] = useState<Scope>(occurrence?.recurring ? "occurrence" : "series");
  // The entire series starts and ends on its own dates, and keeps its own details, not the occurrence's.
  // "This and following" starts at the occurrence, with the occurrence's details.
  const original = (scope === "series" ? series : occurrence) ?? occurrence ?? series,
    timezone = original?.timezone ?? viewerZone();
  const [title, setTitle] = useState(original?.title ?? ""),
    [description, setDescription] = useState(original?.description ?? ""),
    [location, setLocation] = useState(original?.location ?? ""),
    [meeting, setMeeting] = useState(original?.meeting_url ?? ""),
    [participants, setParticipants] = useState(original?.participants.join(", ") ?? ""),
    [epic, setEpic] = useState(original?.epic_id ?? ""),
    [color, setColor] = useState(original?.color ?? ""),
    [allDay, setAllDay] = useState(original?.all_day ?? initialAllDay);
  /** Switches between this occurrence (alone or with the following ones) and the entire series.
   *  Details typed here stay; the others follow. */
  const chooseScope = (next: Scope) => {
    const from = original,
      to = (next === "series" ? series : occurrence) ?? from;
    setScope(next);
    // Only a whole event goes into a synced calendar.
    if (!sync && next !== "series") setCalendar("");
    if (!from || !to || from === to) return;
    const follow = (value: string, was: string, then: string, set: (value: string) => void) => {
      if (value === was) set(then);
    };
    follow(title, from.title, to.title, setTitle);
    follow(description, from.description, to.description, setDescription);
    follow(location, from.location, to.location, setLocation);
    follow(meeting, from.meeting_url ?? "", to.meeting_url ?? "", setMeeting);
    follow(participants, from.participants.join(", "), to.participants.join(", "), setParticipants);
    follow(epic, from.epic_id ?? "", to.epic_id ?? "", setEpic);
    follow(color, from.color ?? "", to.color ?? "", setColor);
    // The dates and times show the chosen one's own.
    setAllDay(to.all_day);
    showDates(to.start_value, to.end_value, to.all_day);
  };
  const initialStartValue = original?.start_value ?? initialStart ?? new Date().toISOString(),
    initialEndValue = original?.end_value ?? initialEnd ?? new Date(Date.now() + 3600000).toISOString();
  const startParts = localParts(initialStartValue, allDay, "09:00"),
    endParts = localParts(initialEndValue, allDay, "10:00");
  const [startDay, setStartDay] = useState(startParts.day),
    [startTime, setStartTime] = useState(startParts.time),
    [endDay, setEndDay] = useState(endParts.day),
    [endTime, setEndTime] = useState(endParts.time);
  /** Shows the dates and times of `item` (or the values the editor opened with). */
  const showDates = (start: string, end: string, isAllDay: boolean) => {
    const nextStart = localParts(start, isAllDay, "09:00"),
      nextEnd = localParts(end, isAllDay, "10:00");
    setStartDay(nextStart.day);
    setStartTime(nextStart.time);
    setEndDay(nextEnd.day);
    setEndTime(nextEnd.time);
  };
  const [repeat, setRepeat] = useState<Repeat>(repeatFrom(series?.recurrence_rule ?? null)),
    [recurrenceChanged, setRecurrenceChanged] = useState(false),
    [interval, setInterval] = useState(intervalFrom(series?.recurrence_rule ?? null)),
    [intervalChanged, setIntervalChanged] = useState(false),
    [until, setUntil] = useState(untilFrom(series?.recurrence_rule ?? null)),
    [untilChanged, setUntilChanged] = useState(false),
    [busy, setBusy] = useState(false),
    [error, setError] = useState<string | null>(null),
    [conflict, setConflict] = useState(false);
  const isExisting = !!series,
    recurring = !!occurrence?.recurring;
  // The planner refuses every change to an event that is read-only in Mosaic, so none is offered.
  // A series whose times are fixed (`times_only`) keeps only its times, repetition and "this and
  // following" locked: one occurrence, and everything else of the series, can change.
  const lockedBecause =
    sync?.read_only && !sync.times_only
      ? (sync.read_only_explanation ?? tc("why an event can't be changed", "it is read-only in Mosaic"))
      : null;
  const timesLockedBecause =
    sync?.read_only && sync.times_only && scope !== "occurrence"
      ? (sync.read_only_explanation ?? tc("why a series' times can't be changed", "they can't be changed from Mosaic"))
      : null;
  /** The synced calendar a local event goes to; "" keeps it in Mosaic only. An event that is
   *  synced is in its own calendar, whenever the editor learns of it. */
  const [target, setCalendar] = useState(""),
    calendar = sync ? sync.calendar_id : target;
  const ownCalendar = sync ? calendars.find((item) => item.id === sync.calendar_id) : undefined,
    calendarChoices = calendars.filter((item) => item.writable || item.id === sync?.calendar_id);
  const inheritedColor = epics.find((item) => item.id === epic)?.color ?? "#5b8def",
    visibleColor = color || inheritedColor;
  const input = useMemo<CreatePlannerEvent>(
    () => ({
      title: title.trim(),
      description,
      location,
      meeting_url: meeting.trim() || null,
      participants: participants
        .split(",")
        .map((value) => value.trim())
        .filter(Boolean),
      epic_id: epic || null,
      color: color || null,
      all_day: allDay,
      start_value: allDay ? startDay : localInstant(startDay, startTime),
      end_value: allDay ? endDay : localInstant(endDay, endTime),
      timezone,
      recurrence_rule:
        scope === "occurrence"
          ? null
          : !recurrenceChanged && series?.recurrence_rule
            ? series.recurrence_rule
            : recurrence(repeat, interval, until, series?.recurrence_rule ?? null, {
                interval: intervalChanged,
                until: untilChanged,
              }),
    }),
    [
      title,
      description,
      location,
      meeting,
      participants,
      epic,
      color,
      allDay,
      startDay,
      startTime,
      endDay,
      endTime,
      timezone,
      scope,
      repeat,
      recurrenceChanged,
      series?.recurrence_rule,
      interval,
      intervalChanged,
      until,
      untilChanged,
    ],
  );
  // A series whose times are fixed is saved with its times exactly as stored, so a title edit
  // can't read as a change to them.
  const saved = useMemo<CreatePlannerEvent>(
    () =>
      timesLockedBecause && series
        ? {
            ...input,
            all_day: series.all_day,
            start_value: series.start_value,
            end_value: series.end_value,
            timezone: series.timezone,
            recurrence_rule: series.recurrence_rule,
          }
        : input,
    [input, timesLockedBecause, series],
  );
  const validation = eventError(input, scope !== "occurrence" && repeat !== "none", interval);
  // What the fields held when the editor opened: anything else is an unsaved edit.
  const baseline = useRef<string | null>(null);
  if (baseline.current === null) baseline.current = JSON.stringify(input);
  const latestDirty = useRef<() => boolean>(() => false);
  const fieldsDirty = () => JSON.stringify(input) !== baseline.current;
  latestDirty.current = () => live.current && (fieldsDirty() || (!sync && target !== ""));
  const asking = useRef<Promise<boolean> | null>(null);
  const [draft] = useState<EventDraft>(() => ({
    dirty: () => latestDirty.current(),
    leave: () => {
      if (!latestDirty.current()) return Promise.resolve(true);
      asking.current ??= useUi
        .getState()
        .ask({
          title: t("Discard event changes?"),
          body: t("Your changes to this event have not been saved."),
          confirmLabel: t("Discard changes"),
          danger: true,
        })
        .finally(() => {
          asking.current = null;
        });
      return asking.current;
    },
  }));
  const latestOnDraft = useRef(onDraft);
  latestOnDraft.current = onDraft;
  useEffect(() => {
    latestOnDraft.current?.(draft);
    return () => latestOnDraft.current?.(null);
  }, [draft]);
  // Saving sends the revision the editor opened with, so another change is never overwritten.
  const changedElsewhere = conflict || (!!series && !!latest && latest.revision !== series.revision);
  const run = async (action: () => Promise<unknown>) => {
    if (lock.current || !current()) return;
    lock.current = true;
    setBusy(true);
    setError(null);
    try {
      await action();
      if (current()) onDone();
    } catch (reason) {
      if (current()) {
        setError(errorMessage(reason));
        setConflict(isCoreError(reason) && reason.code === "conflict");
      }
    } finally {
      lock.current = false;
      if (current()) setBusy(false);
    }
  };
  /** A local event goes into a synced calendar as a whole: the series, never one occurrence. */
  const moving = !!series && !sync && !!calendar && scope === "series";
  const save = () =>
    run(async () => {
      if (!series)
        return calendar
          ? calendarSync.createEvent(input, calendar, generation)
          : api.createPlannerEvent(input, generation);
      // What was edited is saved with the move, in one step: a calendar that refuses the event
      // leaves it unedited too, at the revision this editor holds.
      if (moving)
        return calendarSync.moveEvent(
          series.id,
          calendar,
          fieldsDirty() ? { ...input, expected_revision: series.revision } : null,
          generation,
        );
      return recurring && scope === "occurrence"
        ? api.replacePlannerEventOccurrence(series.id, series.revision, occurrence!.occurrence_key, input, generation)
        : recurring && scope === "following"
          ? api.replacePlannerEventOccurrence(
              series.id,
              series.revision,
              occurrence!.occurrence_key,
              input,
              generation,
              "following",
            )
          : api.updatePlannerEvent(series.id, { ...saved, expected_revision: series.revision }, generation);
    });
  const remove = () =>
    series &&
    run(() =>
      recurring && scope === "occurrence"
        ? api.cancelPlannerEventOccurrence(series.id, series.revision, occurrence!.occurrence_key, generation)
        : recurring && scope === "following"
          ? api.cancelPlannerEventOccurrence(
              series.id,
              series.revision,
              occurrence!.occurrence_key,
              generation,
              "following",
            )
          : api.archivePlannerEvent(series.id, series.revision, generation),
    );
  /** Converts the fields shown now, keeping their days. */
  const toggleAllDay = (checked: boolean) => {
    setAllDay(checked);
    if (checked) {
      // All-day ends are exclusive: through the last day the timed event touches.
      setEndDay(endDay > startDay ? (endTime === "00:00" ? endDay : nextDay(endDay)) : nextDay(startDay));
    } else {
      setStartTime("09:00");
      setEndDay(startDay);
      setEndTime("10:00");
    }
  };
  return (
    <DesignSystemScope
      as="aside"
      className="planner-editor event-editor planner-editor-design"
      aria-label={isExisting ? t("Edit {title}", { title }) : t("New event")}
    >
      <header>
        <h2>{isExisting ? t("Event") : t("New event")}</h2>
        <IconButton label={t("Close event editor")} onClick={onClose}>
          <X size={16} />
        </IconButton>
      </header>
      {changedElsewhere && (
        <Notice tone="warning">
          {t("This event changed elsewhere.")}{" "}
          {onReload && (
            <Button
              disabled={busy}
              onClick={() =>
                void draft.leave().then((ok) => {
                  if (ok && live.current) onReload();
                })
              }
            >
              {t("Reload latest")}
            </Button>
          )}
        </Notice>
      )}
      {error && !conflict && <Notice tone="error">{error}</Notice>}
      {lockedBecause && (
        <Notice>{t("This event can't be changed here because {lockedBecause}.", { lockedBecause })}</Notice>
      )}
      {timesLockedBecause && (
        <Notice>
          {t(
            "The times and repetition of this series can't be changed here because {timesLockedBecause}. Its other details, and single occurrences, can.",
            { timesLockedBecause },
          )}
        </Notice>
      )}
      {sync?.unsendable && (
        <Notice tone="warning">
          {t(
            "The calendar service can't take this change, so none of it was sent: {unsendable}. Change the event again to retry.",
            { unsendable: sync.unsendable },
          )}
        </Notice>
      )}
      {sync?.create_refused && (
        <Notice tone="warning">
          {t("The calendar account refused this event, so it is in Mosaic only. Changing it sends it again.")}
        </Notice>
      )}
      <fieldset className="planner-editor-fields" disabled={busy || !!lockedBecause} aria-label={t("Event details")}>
        {recurring && (
          <fieldset className="event-scope">
            <legend>{tc("which occurrences of a repeating event to change", "Edit")}</legend>
            <label>
              <input
                name={scopeName}
                type="radio"
                checked={scope === "occurrence"}
                onChange={() => chooseScope("occurrence")}
              />{" "}
              {t("This occurrence")}
            </label>
            <label>
              <input
                name={scopeName}
                type="radio"
                disabled={!!sync?.times_only}
                checked={scope === "following"}
                onChange={() => chooseScope("following")}
              />{" "}
              {t("This and following events")}
            </label>
            <label>
              <input
                name={scopeName}
                type="radio"
                checked={scope === "series"}
                onChange={() => chooseScope("series")}
              />{" "}
              {t("Entire series")}
            </label>
          </fieldset>
        )}
        <label>
          {t("Title")}
          <input className="mds-input" autoFocus value={title} onChange={(event) => setTitle(event.target.value)} />
        </label>
        <label>
          {t("Description")}
          <textarea
            className="mds-input"
            rows={4}
            value={description}
            onChange={(event) => setDescription(event.target.value)}
          />
        </label>
        <label className="event-check">
          <input
            type="checkbox"
            checked={allDay}
            disabled={!!timesLockedBecause}
            onChange={(event) => toggleAllDay(event.target.checked)}
          />{" "}
          {t("All day")}
        </label>
        <div className={`event-date-fields ${allDay ? "all-day" : ""}`}>
          <label>
            {t("Start day")}
            <CalendarDateInput value={startDay} onChange={setStartDay} disabled={!!timesLockedBecause} />
          </label>
          {!allDay && (
            <label>
              {t("Start time")}
              <input
                className="mds-input"
                type="time"
                step="900"
                disabled={!!timesLockedBecause}
                value={startTime}
                onChange={(event) => setStartTime(event.target.value)}
              />
            </label>
          )}
          <label>
            {t("End day")}
            <CalendarDateInput value={endDay} onChange={setEndDay} disabled={!!timesLockedBecause} />
          </label>
          {!allDay && (
            <label>
              {t("End time")}
              <input
                className="mds-input"
                type="time"
                step="900"
                disabled={!!timesLockedBecause}
                value={endTime}
                onChange={(event) => setEndTime(event.target.value)}
              />
            </label>
          )}
        </div>
        <p className="panel-meta">
          {timezone !== viewerZone()
            ? t("Times in {viewerZone} · the event's time zone is {timezone}", { viewerZone: viewerZone(), timezone })
            : t("Times in {viewerZone}", { viewerZone: viewerZone() })}
        </p>
        {validation && validation !== t("Enter a title.") && <Notice tone="error">{validation}</Notice>}
        {scope !== "occurrence" && (
          <>
            <div className="planner-editor-row">
              <label>
                {t("Repeat")}
                <select
                  className="mds-input"
                  disabled={!!timesLockedBecause}
                  value={repeat}
                  onChange={(event) => {
                    setRecurrenceChanged(true);
                    setRepeat(event.target.value as Repeat);
                  }}
                >
                  <option value="none">{t("Does not repeat")}</option>
                  <option value="daily">{t("Daily")}</option>
                  <option value="weekdays">{t("Weekdays")}</option>
                  <option value="weekly">{t("Weekly")}</option>
                  <option value="monthly">{t("Monthly")}</option>
                  <option value="yearly">{t("Yearly")}</option>
                  {repeat === "custom" && <option value="custom">{t("Custom (kept as written)")}</option>}
                </select>
              </label>
              {repeat !== "none" && (
                <label>
                  {t("Every")}
                  <input
                    className="mds-input"
                    type="number"
                    min="1"
                    max="366"
                    disabled={!!timesLockedBecause}
                    value={interval}
                    aria-invalid={validation === t("Repeat every 1 to 366 periods.") ? true : undefined}
                    onChange={(event) => {
                      setRecurrenceChanged(true);
                      setIntervalChanged(true);
                      setInterval(Number(event.target.value));
                    }}
                  />
                </label>
              )}
            </div>
            {repeat !== "none" && (
              <label>
                {t("Repeat until")}
                <input
                  className="mds-input"
                  type="date"
                  disabled={!!timesLockedBecause}
                  value={until}
                  onChange={(event) => {
                    setRecurrenceChanged(true);
                    setUntilChanged(true);
                    setUntil(event.target.value);
                  }}
                />
              </label>
            )}
          </>
        )}
        {(calendarChoices.length > 0 || !!sync) && (
          <>
            <label>
              {t("Calendar")}
              <select
                className="mds-input"
                value={calendar}
                disabled={!!sync || (isExisting && scope !== "series")}
                aria-describedby={calendarHint}
                onChange={(event) => setCalendar(event.target.value)}
              >
                {!sync && <option value="">{t("Mosaic only (not synced)")}</option>}
                {sync && !ownCalendar && <option value={sync.calendar_id}>{t("A synced calendar")}</option>}
                {calendarChoices.map((item) => (
                  <option value={item.id} key={item.id}>
                    {item.label}
                  </option>
                ))}
              </select>
            </label>
            <p className="panel-meta" id={calendarHint}>
              {sync
                ? sync.pending && !sync.create_refused
                  ? t("Synced. A change made in Mosaic is waiting to be sent.")
                  : t("Synced. An event stays in the calendar it is in.")
                : isExisting && scope !== "series"
                  ? t("Choose “Entire series” to put a repeating event into a synced calendar.")
                  : calendar
                    ? t("Saved here first, then sent to the calendar account at the next sync.")
                    : t("Kept in this vault only.")}
            </p>
          </>
        )}
        <label>
          {t("Epic")}
          <select className="mds-input" value={epic} onChange={(event) => setEpic(event.target.value)}>
            <option value="">{t("No epic")}</option>
            {epics
              .filter((item) => !item.archived_at)
              .map((item) => (
                <option value={item.id} key={item.id}>
                  {item.title}
                </option>
              ))}
          </select>
        </label>
        <label>
          {t("Color")}
          <span className="event-color-control">
            <input
              className="mds-input"
              aria-label={t("Color")}
              type="color"
              value={visibleColor}
              onChange={(event) => setColor(event.target.value)}
            />
            <output>
              <i style={{ backgroundColor: visibleColor }} />
              {color ? visibleColor : epic ? t("Epic color") : t("Default color")}
            </output>
            {color && (
              <Button type="button" onClick={() => setColor("")}>
                {epic ? t("Use epic") : t("Use default")}
              </Button>
            )}
          </span>
        </label>
        <label>
          {t("Location")}
          <input className="mds-input" value={location} onChange={(event) => setLocation(event.target.value)} />
        </label>
        <label>
          {t("Meeting URL")}
          <input
            className="mds-input"
            type="url"
            value={meeting}
            onChange={(event) => setMeeting(event.target.value)}
          />
        </label>
        <label>
          {t("Participants")}
          <input
            className="mds-input"
            value={participants}
            data-untranslated
            // i18n-ignore: example addresses, not words
            placeholder="anna@example.com, sam@example.com"
            onChange={(event) => setParticipants(event.target.value)}
          />
        </label>
        {series && !lockedBecause && (
          <ActivityTimeline designSystem kind="event" id={series.id} revision={series.revision} />
        )}
      </fieldset>
      {/* Outside the disabled fields, so the history of a read-only event can still be read. */}
      {series && lockedBecause && (
        <ActivityTimeline designSystem kind="event" id={series.id} revision={series.revision} />
      )}
      <footer>
        {lockedBecause ? (
          <>
            <span />
            <Button variant="secondary" onClick={onClose}>
              {t("Close")}
            </Button>
          </>
        ) : (
          <>
            {series ? (
              <Button variant="danger" disabled={busy} onClick={() => void remove()}>
                {recurring && scope === "occurrence"
                  ? t("Delete occurrence")
                  : recurring && scope === "following"
                    ? t("Delete this and following")
                    : t("Archive")}
              </Button>
            ) : (
              <span />
            )}
            <Button variant="secondary" disabled={busy || !!validation} onClick={() => void save()}>
              {busy ? t("Saving…") : t("Save")}
            </Button>
          </>
        )}
      </footer>
    </DesignSystemScope>
  );
}
