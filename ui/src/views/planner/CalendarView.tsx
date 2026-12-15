import { PlannerUnavailable } from "./PlannerUnavailable";
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import { ChevronLeft, ChevronRight, Download, RefreshCw, Upload } from "lucide-react";
import { Button, Notice, SegmentedControl } from "../../design-system/components";
import { dismissOnEscape, useDismissLayer } from "../../design-system/dismiss";
import { DesignSystemScope } from "../DesignSystemScope";
import "./calendarDesign.css";
import { api, inTauri } from "../../ipc/api";
import { onPlannerReload } from "../../state/plannerChanges";
import {
  errorMessage,
  type CalendarOverlayOccurrence,
  type CalendarOverlayRange,
  type CreatePlannerEvent,
  type EventOccurrence,
  type IcalImportPreview,
  type PlannerCalendarRange,
  type PlannerEpic,
  type PlannerEvent,
  type PlannerTask,
  type PlannerWorkSession,
} from "../../ipc/types";
import { useSettings } from "../../state/settings";
import { useVault } from "../../state/vault";
import { Toolbar } from "../../viewers/Toolbar";
import { EventEditor, type EventDraft } from "./EventEditor";
import { EventArchiveDialog } from "./EventArchiveDialog";
import { CalendarSourcesDialog } from "./CalendarSourcesDialog";
import { IcalImportWizard } from "./IcalImportWizard";
import { MonthView } from "./MonthView";
import { OverlayDetails } from "./OverlayDetails";
import { UnscheduledTray, type TaskDragPreview } from "./UnscheduledTray";
import { WeekView } from "./WeekView";
import { WorkSessionEditor } from "./WorkSessionEditor";
import { fromZonedHour, viewerZone } from "./zonedTime";
import {
  addDays,
  atNoon,
  isoDay,
  itemsOnDay,
  localHour,
  resizeTimedRange,
  type ResizeEdge,
  type CalendarMode,
  visibleDays,
  CALENDAR_END_HOUR,
  sessionHours,
} from "./calendarModel";

const MODE_KEY = "mosaic:planner-calendar-mode";
function storedMode(): CalendarMode {
  try {
    const value = localStorage.getItem(MODE_KEY);
    return value === "month" || value === "day" ? value : "week";
  } catch {
    return "week";
  }
}
const emptyRange = (from: string, to: string): PlannerCalendarRange => ({
  from,
  to,
  events: [],
  work_sessions: [],
  due_markers: [],
  unscheduled_tasks: [],
  workload: [],
});
const emptyOverlay: CalendarOverlayRange = { subscriptions: [], occurrences: [] };
type EditorState = {
  occurrence: EventOccurrence | null;
  series: PlannerEvent | null;
  initialStart?: string;
  initialEnd?: string;
  initialAllDay?: boolean;
  /** Bumped by "Reload latest" to open the same event afresh. */
  reload?: number;
};
type SelectedRange = { day: string; startHour: number; endHour: number };
/** Grid positions are hours on the viewer's clock. */
const localInstant = (day: string, hour: number) => fromZonedHour(day, hour, viewerZone());
const plusIsoDays = (day: string, count: number) => isoDay(addDays(new Date(`${day}T12:00:00`), count));

export function CalendarView(props: { initialMode?: CalendarMode }) {
  const unavailable = useVault((state) => state.vault?.planner_unavailable);
  return unavailable ? (
    <DesignSystemScope>
      <PlannerUnavailable />
    </DesignSystemScope>
  ) : (
    <AvailableCalendarView {...props} />
  );
}

/** A resize shown before the reload: its size, the revision its last write made, and the writes still to go. */
interface Resizing {
  start_value: string;
  end_value: string;
  revision: number;
  pending: number;
  failed: boolean;
}

function AvailableCalendarView({ initialMode }: { initialMode?: CalendarMode }) {
  const vault = useVault((state) => state.vault);
  const root = vault?.root ?? "",
    sunday = useSettings((state) => state.weekStart === "sunday");
  const [mode, setModeState] = useState<CalendarMode>(initialMode ?? storedMode),
    [anchor, setAnchor] = useState(() => atNoon(new Date())),
    [data, setData] = useState<PlannerCalendarRange | null>(null),
    [overlay, setOverlay] = useState<CalendarOverlayRange>(emptyOverlay),
    [epics, setEpics] = useState<PlannerEpic[]>([]),
    [events, setEvents] = useState<PlannerEvent[]>([]),
    [editor, setEditor] = useState<EditorState | null>(null),
    [taskDragPreview, setTaskDragPreview] = useState<TaskDragPreview | null>(null),
    [selectedSessionId, setSelectedSessionId] = useState<string | null>(null),
    [selectedRange, setSelectedRange] = useState<SelectedRange | null>(null),
    [overlayDetails, setOverlayDetails] = useState<CalendarOverlayOccurrence | null>(null),
    [importing, setImporting] = useState<{ preview: IcalImportPreview; fileName: string } | null>(null),
    [sourcesOpen, setSourcesOpen] = useState(false),
    [archivesOpen, setArchivesOpen] = useState(false),
    [error, setError] = useState<string | null>(null),
    /** A failed move, resize or scheduling: a reload doesn't clear it, the person or the next action does. */
    [actionError, setActionError] = useState<string | null>(null),
    [loading, setLoading] = useState(true),
    [show, setShow] = useState({ events: true, sessions: true, due: true });
  const selectedOverlay = useRef(overlayDetails);
  selectedOverlay.current = overlayDetails;
  const editorReturn = useRef<HTMLElement | null>(null);
  const returnEditorFocus = () =>
    requestAnimationFrame(() => {
      const target = editorReturn.current;
      (target?.isConnected
        ? target
        : calendarContainer.current?.querySelector<HTMLElement>('input[type="radio"]:checked')
      )?.focus();
    });
  const calendarContainer = useRef<HTMLDivElement>(null),
    modeFocus = useRef(false),
    retryFocus = useRef(false);
  useEffect(() => {
    if (modeFocus.current || (!loading && retryFocus.current)) {
      const controls = calendarContainer.current?.querySelector<HTMLElement>(
        error && retryFocus.current
          ? "[data-calendar-retry]"
          : 'input[role="radio"]:checked, input[type="radio"]:checked, [role="tab"][aria-selected="true"]',
      );
      controls?.focus();
      modeFocus.current = false;
      retryFocus.current = false;
    }
  }, [mode, loading, error]);
  const live = useRef(true),
    loadVersion = useRef(0);
  const current = useCallback(() => live.current && vault === useVault.getState().vault, [vault]);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
      loadVersion.current++;
    };
  }, []);
  const [previewing, setPreviewing] = useState(false);
  const importGeneration = useRef(0);
  const importInput = useRef<HTMLInputElement>(null);
  // The Calendars dropdown: its checkboxes keep it open; a press outside or Escape closes it.
  const [calendarsOpen, setCalendarsOpen] = useState(false);
  const calendars = useRef<HTMLDetailsElement>(null);
  const calendarsSummary = useRef<HTMLElement>(null);
  useDismissLayer({
    open: calendarsOpen,
    inside: () => [calendars.current],
    onDismiss: (reason) => {
      setCalendarsOpen(false);
      if (reason === "escape") calendarsSummary.current?.focus();
    },
  });
  // The dropdown stays open beneath the dialog, which returns focus to the button that opened it.
  const openFromCalendars = (button: HTMLElement, open: (value: boolean) => void) => {
    editorReturn.current = button;
    open(true);
  };
  const days = useMemo(() => visibleDays(anchor, mode, sunday), [anchor, mode, sunday]),
    from = isoDay(days[0]),
    // Week and Month view end on a Friday: load that weekend too, to point at what it holds.
    to = isoDay(mode === "day" ? days.at(-1)! : addDays(days.at(-1)!, 2));
  /** Weekend days next to the visible weeks, which Week and Month view leave out. */
  const weekendDays =
    mode === "day"
      ? []
      : days.filter((date) => date.getDay() === 5).flatMap((friday) => [addDays(friday, 1), addDays(friday, 2)]);
  const timezone = viewerZone();
  const loadedRoot = useRef(root);
  const load = useCallback(async () => {
    if (!root || !current()) return;
    const version = ++loadVersion.current;
    const valid = () => current() && version === loadVersion.current;
    if (loadedRoot.current !== root) {
      loadedRoot.current = root;
      setData(null);
      setOverlay(emptyOverlay);
      setEpics([]);
      setEvents([]);
    }
    setLoading(true);
    try {
      const results = await Promise.allSettled([
        api.plannerCalendarRange(from, to),
        api.calendarOverlayRange(from, to, timezone),
        api.plannerEpics(false, false),
        api.plannerEvents(false, false),
      ]);
      if (!valid()) return;
      const [range, nextOverlay, nextEpics, nextEvents] = results;
      if (range.status === "fulfilled") setData(range.value);
      if (nextEpics.status === "fulfilled") setEpics(nextEpics.value);
      if (nextEvents.status === "fulfilled") setEvents(nextEvents.value);
      if (nextOverlay.status === "fulfilled") {
        setOverlay(nextOverlay.value);
      } else {
        // Feed rendering and the subscription list are independent: even on the first
        // load, an invalid cache must not hide calendars the person can edit or remove.
        try {
          const subscriptions = await api.calendarSubscriptions();
          if (!valid()) return;
          setOverlay((previous) => ({
            subscriptions,
            occurrences: previous.occurrences.filter((event) =>
              subscriptions.some((item) => item.id === event.source_id && item.visible),
            ),
          }));
        } catch {
          // Keep the last successful list and occurrences when metadata is unavailable too.
        }
      }
      if (!valid()) return;
      const failures = results.filter((result) => result.status === "rejected");
      setError(failures.length ? failures.map((result) => errorMessage(result.reason)).join("; ") : null);
    } catch (reason) {
      if (valid()) {
        setError(errorMessage(reason));
      }
    } finally {
      if (valid()) setLoading(false);
    }
  }, [root, from, to, timezone, current]);
  useEffect(() => {
    void load();
  }, [load]);
  // Changes made elsewhere: one reload per burst, shared with the other planner views.
  useEffect(() => {
    const subscription = onPlannerReload(root, () => void load());
    return () => subscription.stop();
  }, [root, load]);
  const refreshSubscriptions = useCallback(
    async (force = false) => {
      if (!current()) return;
      try {
        await api.refreshCalendarSubscriptions(force);
        if (current()) await load();
      } catch (reason) {
        if (current()) setError(errorMessage(reason));
      }
    },
    [load, current],
  );
  useEffect(() => {
    if (!root) return;
    void refreshSubscriptions(false);
    const timer = window.setInterval(() => void refreshSubscriptions(false), 300000);
    const focus = () => void refreshSubscriptions(false);
    window.addEventListener("focus", focus);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", focus);
    };
  }, [root, refreshSubscriptions]);
  const setMode = (next: CalendarMode) => {
    if (next === mode) return;
    modeFocus.current = true;
    setSelectedRange(null);
    setModeState(next);
    try {
      localStorage.setItem(MODE_KEY, next);
    } catch {
      /* convenience only */
    }
  };
  const step = (amount: number) =>
    setAnchor((current) =>
      mode === "month"
        ? new Date(current.getFullYear(), current.getMonth() + amount, 1, 12)
        : addDays(current, amount * (mode === "week" ? 7 : 1)),
    );
  const title =
    mode === "month"
      ? anchor.toLocaleDateString(undefined, { month: "long", year: "numeric" })
      : mode === "day"
        ? anchor.toLocaleDateString(undefined, { weekday: "long", day: "numeric", month: "long", year: "numeric" })
        : `${days[0].toLocaleDateString(undefined, { day: "numeric", month: "short" })} – ${days.at(-1)!.toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" })}`;
  /** The open event editor's unsaved edits, asked about before the editor is replaced or closed. */
  const editorDraft = useRef<EventDraft | null>(null);
  const leaveEditor = () => editorDraft.current?.leave() ?? Promise.resolve(true);
  const openEvent = async (seriesId: string, key: string) => {
    if (!(await leaveEditor())) return;
    setSelectedRange(null);
    setSelectedSessionId(null);
    const occurrence = data?.events.find((item) => item.series_id === seriesId && item.occurrence_key === key) ?? null,
      series = events.find((item) => item.id === seriesId) ?? null;
    setEditor({ occurrence, series });
  };
  const selectSession = async (session: PlannerWorkSession) => {
    if (!(await leaveEditor())) return;
    setEditor(null);
    setOverlayDetails(null);
    setSelectedRange(null);
    setSelectedSessionId(session.id);
  };
  const newEvent = async (day = isoDay(anchor), startHour = 9, endHour = 10, allDay = false) => {
    if (!(await leaveEditor())) return;
    setSelectedSessionId(null);
    setEditor({
      occurrence: null,
      series: null,
      initialStart: allDay ? day : localInstant(day, startHour),
      initialEnd: allDay ? plusIsoDays(day, 1) : localInstant(day, endHour),
      initialAllDay: allDay,
    });
  };
  /** Shows a written work session right away, with its new revision; the reload reconciles it. */
  const applyWorkSession = (written: PlannerWorkSession) =>
    setData(
      (shown) =>
        shown && {
          ...shown,
          work_sessions: shown.work_sessions.map((item) =>
            item.session.id === written.id ? { ...item, session: written } : item,
          ),
        },
    );
  /** Shows a written event right away: the series' new revision, and where a single event or the
   *  replaced occurrence now sits. */
  const applyEvent = (written: PlannerEvent, occurrence: EventOccurrence) => {
    const seriesId = written.series_id ?? written.id;
    setEvents((list) => list.map((item) => (item.id === written.id ? written : item)));
    setData(
      (shown) =>
        shown && {
          ...shown,
          events: shown.events.map((item) =>
            item.series_id === seriesId && item.occurrence_key === occurrence.occurrence_key
              ? {
                  ...item,
                  all_day: written.all_day,
                  start_value: written.start_value,
                  end_value: written.end_value,
                  timezone: written.timezone,
                }
              : item,
          ),
        },
    );
  };
  const sessionAction = async <T,>(action: () => Promise<T>, apply?: (written: T) => void) => {
    if (!current()) return;
    setActionError(null);
    try {
      const written = await action();
      if (!current()) return;
      apply?.(written);
      await load();
    } catch (reason) {
      if (current()) setActionError(errorMessage(reason));
    }
  };
  /** Resizes in progress, by item: the size they show and the revision their last write made. */
  const resizing = useRef(new Map<string, Resizing>()),
    resizeQueue = useRef(new Map<string, Promise<void>>()),
    [, redraw] = useReducer((count: number) => count + 1, 0);
  /** The newest revision of each event series this view wrote. */
  const seriesWritten = useRef(new Map<string, number>()),
    latestEvents = useRef(events);
  latestEvents.current = events;
  // A reload that shows a resize's last write ends it.
  useEffect(() => {
    for (const [key, entry] of resizing.current) {
      if (entry.pending) continue;
      const [kind, id] = key.split(":"),
        loaded =
          kind === "session"
            ? data?.work_sessions.find((item) => item.session.id === id)?.session.revision
            : events.find((item) => item.id === id)?.revision;
      if (loaded === undefined || loaded >= entry.revision) resizing.current.delete(key);
    }
  }, [data, events]);
  /**
   * Resizes an item from the size it shows now, including resizes still being written, and writes
   * one resize at a time, each expecting the revision the one before it made.
   */
  const queueResize = (
    key: string,
    item: { start_value: string; end_value: string },
    revision: number,
    delta: number,
    edge: ResizeEdge,
    write: (range: { start_value: string; end_value: string }, revision: number) => Promise<number>,
  ) => {
    const entry = resizing.current.get(key) ?? { ...item, revision, pending: 0, failed: false },
      range = resizeTimedRange(entry.start_value, entry.end_value, delta, edge);
    Object.assign(entry, range);
    entry.pending++;
    resizing.current.set(key, entry);
    setActionError(null);
    redraw();
    const step = async () => {
      try {
        if (entry.failed || !current()) return;
        entry.revision = await write(range, entry.revision);
      } catch (reason) {
        // Later steps built on this one: they are dropped, and the item shows what is stored.
        entry.failed = true;
        if (resizing.current.get(key) === entry) resizing.current.delete(key);
        if (current()) setActionError(errorMessage(reason));
      } finally {
        entry.pending--;
        if (!entry.pending && current()) {
          redraw();
          void load();
        }
      }
    };
    resizeQueue.current.set(key, (resizeQueue.current.get(key) ?? Promise.resolve()).then(step));
  };
  const scheduleTask = (task: PlannerTask, day: string, hour: number | null) => {
    return sessionAction(() =>
      api.createPlannerWorkSession({
        task_id: task.id,
        all_day: hour === null,
        start_value: hour === null ? day : localInstant(day, hour),
        // As long as the task's estimate, ending by the last hour the calendar shows.
        end_value:
          hour === null
            ? plusIsoDays(day, 1)
            : localInstant(
                day,
                Math.max(hour + 0.25, Math.min(hour + sessionHours(task.estimate_minutes), CALENDAR_END_HOUR)),
              ),
        timezone,
      }),
    );
  };
  /** A task dropped from Open tasks or from a Board card (in another pane): a work session as long
   *  as its estimate, or all day when dropped on a day without an hour. */
  const dropTask = async (taskId: string, day: string, hour: number | null) => {
    if (!current()) return;
    setActionError(null);
    let task: PlannerTask | undefined;
    try {
      task = (await api.plannerTasks()).find((item) => item.id === taskId);
    } catch {
      task = undefined;
    }
    task ??= data?.unscheduled_tasks.find((item) => item.id === taskId);
    if (!current()) return;
    if (!task) return setActionError("This task is archived or deleted, so it can't be scheduled.");
    if (task.status === "done") return setActionError(`“${task.title}” is done, so it can't be scheduled.`);
    await scheduleTask(task, day, hour);
  };
  const moveSession = (session: PlannerWorkSession, day: string, hour: number | null) => {
    if (hour === null) {
      const duration = session.all_day
        ? Math.max(
            1,
            Math.round(
              (Date.parse(`${session.end_value}T00:00:00Z`) - Date.parse(`${session.start_value}T00:00:00Z`)) /
                86400000,
            ),
          )
        : 1;
      if (session.all_day && session.start_value === day) return;
      void sessionAction(
        () =>
          api.updatePlannerWorkSession(session.id, {
            expected_revision: session.revision,
            all_day: true,
            start_value: day,
            end_value: plusIsoDays(day, duration),
            timezone: session.timezone,
          }),
        applyWorkSession,
      );
      return;
    }
    // The grid shows a session at the viewer's wall-clock time, so place it there too.
    const duration = session.all_day
        ? 60
        : Math.max(15, (Date.parse(session.end_value) - Date.parse(session.start_value)) / 60000),
      start = localInstant(day, hour),
      end = new Date(Date.parse(start) + duration * 60000).toISOString();
    if (
      !session.all_day &&
      Date.parse(start) === Date.parse(session.start_value) &&
      Date.parse(end) === Date.parse(session.end_value)
    )
      return;
    void sessionAction(
      () =>
        api.updatePlannerWorkSession(session.id, {
          expected_revision: session.revision,
          all_day: false,
          start_value: start,
          end_value: end,
          timezone: session.timezone,
        }),
      applyWorkSession,
    );
  };
  const moveSessionToDay = (session: PlannerWorkSession, day: string) =>
    moveSession(session, day, session.all_day ? null : localHour(session.start_value, viewerZone()));
  const resizeSession = (session: PlannerWorkSession, delta: number, edge: ResizeEdge = "end") => {
    if (session.all_day || !delta || !current()) return;
    queueResize(`session:${session.id}`, session, session.revision, delta, edge, async (range, revision) => {
      const written = await api.updatePlannerWorkSession(session.id, {
        expected_revision: revision,
        all_day: false,
        ...range,
        timezone: session.timezone,
      });
      if (current()) applyWorkSession(written);
      return written.revision;
    });
  };
  const resizeEvent = (occurrence: EventOccurrence, delta: number, edge: ResizeEdge = "end") => {
    if (!current()) return;
    const series = events.find((item) => item.id === occurrence.series_id);
    if (!series || occurrence.all_day || !delta) return;
    const key = `event:${occurrence.series_id}:${occurrence.occurrence_key}`;
    queueResize(key, occurrence, series.revision, delta, edge, async (range) => {
      // Resizing another occurrence of the series makes a newer revision too.
      const revision = Math.max(
        series.revision,
        latestEvents.current.find((item) => item.id === series.id)?.revision ?? 0,
        seriesWritten.current.get(series.id) ?? 0,
      );
      const written = await writeEventResize(occurrence, series, range, revision);
      seriesWritten.current.set(series.id, Math.max(written.revision, seriesWritten.current.get(series.id) ?? 0));
      return written.revision;
    });
  };
  const writeEventResize = (
    occurrence: EventOccurrence,
    series: PlannerEvent,
    range: { start_value: string; end_value: string },
    revision: number,
  ) => {
    const next = { ...occurrence, ...range },
      input: CreatePlannerEvent = {
        title: next.title,
        description: next.description,
        location: next.location,
        meeting_url: next.meeting_url,
        participants: next.participants,
        epic_id: next.epic_id,
        color: next.color,
        all_day: false,
        start_value: next.start_value,
        end_value: next.end_value,
        timezone: next.timezone,
        recurrence_rule: next.recurring ? null : series.recurrence_rule,
      };
    return next.recurring
      ? api.replacePlannerEventOccurrence(series.id, revision, next.occurrence_key, input)
      : api.updatePlannerEvent(series.id, { ...input, expected_revision: revision });
  };
  const moveEvent = async (occurrence: EventOccurrence, day: string, hour?: number | null) => {
    if (!current()) return;
    const series = events.find((item) => item.id === occurrence.series_id);
    if (!series) return;
    setActionError(null);
    let start: string, end: string;
    if (occurrence.all_day) {
      const duration = Math.max(
        1,
        Math.round(
          (Date.parse(`${occurrence.end_value}T00:00:00Z`) - Date.parse(`${occurrence.start_value}T00:00:00Z`)) /
            86400000,
        ),
      );
      start = day;
      end = plusIsoDays(day, duration);
    } else {
      const duration = Math.max(15, (Date.parse(occurrence.end_value) - Date.parse(occurrence.start_value)) / 60000),
        targetHour = hour ?? localHour(occurrence.start_value, viewerZone());
      start = localInstant(day, targetHour);
      end = new Date(Date.parse(start) + duration * 60000).toISOString();
    }
    const input: CreatePlannerEvent = {
      title: occurrence.title,
      description: occurrence.description,
      location: occurrence.location,
      meeting_url: occurrence.meeting_url,
      participants: occurrence.participants,
      epic_id: occurrence.epic_id,
      color: occurrence.color,
      all_day: occurrence.all_day,
      start_value: start,
      end_value: end,
      timezone: occurrence.timezone,
      recurrence_rule: occurrence.recurring ? null : series.recurrence_rule,
    };
    try {
      const written = occurrence.recurring
        ? await api.replacePlannerEventOccurrence(series.id, series.revision, occurrence.occurrence_key, input)
        : await api.updatePlannerEvent(series.id, { ...input, expected_revision: series.revision });
      if (!current()) return;
      applyEvent(written, occurrence);
      // A move made in the grid doesn't throw away edits typed in the editor.
      if (!editorDraft.current?.dirty()) setEditor(null);
      await load();
    } catch (reason) {
      if (current()) setActionError(errorMessage(reason));
    }
  };
  const deleteEvent = (occurrence: EventOccurrence) => {
    const series = events.find((item) => item.id === occurrence.series_id);
    if (!series) return;
    if (!editorDraft.current?.dirty()) setEditor(null);
    void sessionAction(async () => {
      if (occurrence.recurring) {
        await api.cancelPlannerEventOccurrence(series.id, series.revision, occurrence.occurrence_key);
        return;
      }
      const archived = await api.archivePlannerEvent(series.id, series.revision);
      if (current()) await api.trashPlannerEvent(archived.id, archived.revision);
    });
  };
  const chooseIcal = async (file: File) => {
    const version = ++importGeneration.current;
    const valid = () => current() && version === importGeneration.current;
    setPreviewing(true);
    try {
      if (file.size > 10 * 1024 * 1024) throw new Error("iCalendar files must be 10 MB or smaller");
      const content = await file.text();
      if (!valid()) return;
      const preview = await api.previewPlannerIcal(content, "ics-file", timezone);
      if (valid()) {
        setImporting({ preview, fileName: file.name });
        setError(null);
      }
    } catch (reason) {
      if (valid()) setError(errorMessage(reason));
    } finally {
      if (valid()) {
        setPreviewing(false);
        if (importInput.current) importInput.current.value = "";
      }
    }
  };
  const exportIcal = async () => {
    if (!current()) return;
    try {
      if (inTauri) {
        const { save } = await import("@tauri-apps/plugin-dialog");
        if (!current()) return;
        const path = await save({
          title: "Export Mosaic calendar",
          defaultPath: "mosaic-calendar.ics",
          filters: [{ name: "iCalendar", extensions: ["ics"] }],
        });
        if (path && current()) await api.exportPlannerIcalFile(path);
      } else {
        const content = await api.exportPlannerIcal();
        if (!current()) return;
        const url = URL.createObjectURL(new Blob([content], { type: "text/calendar" })),
          link = document.createElement("a");
        link.href = url;
        link.download = "mosaic-calendar.ics";
        link.click();
        URL.revokeObjectURL(url);
      }
      if (current()) setError(null);
    } catch (reason) {
      if (current()) setError(errorMessage(reason));
    }
  };
  const toggleSubscription = async (id: string, visible: boolean) => {
    const item = overlay.subscriptions.find((value) => value.id === id);
    if (!item) return;
    try {
      await api.updateCalendarSubscription(item.id, item.name, item.color, visible, item.refresh_minutes);
      await load();
    } catch (reason) {
      setError(errorMessage(reason));
    }
  };
  const importOverlay = async (item: CalendarOverlayOccurrence) => {
    if (!current()) return;
    try {
      await api.createPlannerEvent({
        title: item.title,
        description: item.description,
        location: item.location,
        meeting_url: item.meeting_url,
        participants: [],
        epic_id: null,
        color: item.color,
        all_day: item.all_day,
        start_value: item.start_value,
        end_value: item.end_value,
        timezone: item.timezone,
        recurrence_rule: null,
      });
      if (!current()) return;
      const same = selectedOverlay.current === item;
      if (same) setOverlayDetails(null);
      await load();
      if (same) returnEditorFocus();
    } catch (reason) {
      if (current()) setError(errorMessage(reason));
      throw reason;
    }
  };
  const loadedData = data ?? emptyRange(from, to),
    /** A resize still being written, or not reloaded yet, if the item has one. */
    resized = (key: string, loadedRevision: number) => {
      const entry = resizing.current.get(key);
      return entry && (entry.pending > 0 || loadedRevision < entry.revision) ? entry : null;
    },
    seriesRevision = (id: string) => events.find((item) => item.id === id)?.revision ?? 0,
    selectedData: PlannerCalendarRange = resizing.current.size
      ? {
          ...loadedData,
          work_sessions: loadedData.work_sessions.map((item) => {
            const entry = resized(`session:${item.session.id}`, item.session.revision);
            return entry
              ? {
                  ...item,
                  session: {
                    ...item.session,
                    start_value: entry.start_value,
                    end_value: entry.end_value,
                    revision: Math.max(entry.revision, item.session.revision),
                  },
                }
              : item;
          }),
          events: loadedData.events.map((item) => {
            const entry = resized(`event:${item.series_id}:${item.occurrence_key}`, seriesRevision(item.series_id));
            return entry ? { ...item, start_value: entry.start_value, end_value: entry.end_value } : item;
          }),
        }
      : loadedData,
    selectedSession = selectedSessionId
      ? (selectedData.work_sessions.find((item) => item.session.id === selectedSessionId) ?? null)
      : null,
    today = isoDay(new Date());
  return (
    <div
      ref={calendarContainer}
      className={`planner-calendar-page ${editor || overlayDetails || selectedSession ? "with-editor" : ""} ${editor || selectedSession || overlayDetails ? "with-design-editor" : ""}`}
    >
      <DesignSystemScope
        as="main"
        className="planner-calendar calendar-design"
        aria-label="Calendar"
        onClickCapture={(event) => {
          const target = (event.target as HTMLElement).closest<HTMLElement>('button,[role="button"]');
          if (target) editorReturn.current = target;
        }}
        onKeyDownCapture={(event) => {
          if (event.key === "Enter" || event.key === " ") {
            const target = (event.target as HTMLElement).closest<HTMLElement>('button,[role="button"]');
            if (target) editorReturn.current = target;
          }
        }}
      >
        <Toolbar>
          <Button className="icon" aria-label="Previous period" onClick={() => step(-1)}>
            <ChevronLeft size={16} />
          </Button>
          <Button className="icon" aria-label="Next period" onClick={() => step(1)}>
            <ChevronRight size={16} />
          </Button>
          <Button onClick={() => setAnchor(atNoon(new Date()))}>Today</Button>
          <h2 className="calendar-title">{title}</h2>
          <span className="spacer" />
          <details
            ref={calendars}
            className="calendar-chooser"
            open={calendarsOpen}
            onToggle={(event) => setCalendarsOpen(event.currentTarget.open)}
            onKeyDown={calendarsOpen ? dismissOnEscape : undefined}
          >
            <summary ref={calendarsSummary}>Calendars</summary>
            <div>
              <label>
                <input
                  type="checkbox"
                  checked={show.events}
                  onChange={(event) => setShow((value) => ({ ...value, events: event.target.checked }))}
                />{" "}
                Local events
              </label>
              <label>
                <input
                  type="checkbox"
                  checked={show.sessions}
                  onChange={(event) => setShow((value) => ({ ...value, sessions: event.target.checked }))}
                />{" "}
                Work sessions
              </label>
              <label>
                <input
                  type="checkbox"
                  checked={show.due}
                  onChange={(event) => setShow((value) => ({ ...value, due: event.target.checked }))}
                />{" "}
                Due dates
              </label>
              {overlay.subscriptions.map((item) => (
                <label key={item.id}>
                  <input
                    type="checkbox"
                    checked={item.visible}
                    onChange={(event) => void toggleSubscription(item.id, event.target.checked)}
                  />
                  <i style={{ background: item.source_color ?? item.color }} /> {item.name} 🔒
                </label>
              ))}
              <Button onClick={(event) => openFromCalendars(event.currentTarget, setArchivesOpen)}>
                Archived local events…
              </Button>
              <Button onClick={(event) => openFromCalendars(event.currentTarget, setSourcesOpen)}>
                Manage subscriptions…
              </Button>
            </div>
          </details>
          <input
            ref={importInput}
            hidden
            type="file"
            accept=".ics,text/calendar"
            onChange={(event) => {
              const file = event.target.files?.[0];
              if (file) void chooseIcal(file);
            }}
          />
          <Button disabled={previewing} aria-label="Import iCalendar file" onClick={() => importInput.current?.click()}>
            <Upload size={14} /> {previewing ? "Reading…" : "Import"}
          </Button>
          <Button aria-label="Export iCalendar file" onClick={() => void exportIcal()}>
            <Download size={14} /> Export
          </Button>
          <Button
            onClick={() => {
              setSelectedRange(null);
              void newEvent();
            }}
          >
            New event
          </Button>
          <Button
            className="icon"
            aria-label="Refresh calendar"
            disabled={loading}
            onClick={() => void refreshSubscriptions(true)}
          >
            <RefreshCw size={15} />
          </Button>
          <SegmentedControl<CalendarMode>
            label="Calendar view"
            value={mode}
            options={[
              { value: "month", label: "Month" },
              { value: "week", label: "Week" },
              { value: "day", label: "Day" },
            ]}
            onChange={setMode}
          />
        </Toolbar>
        {error && (
          <Notice tone="error">
            {error}
            <Button
              data-calendar-retry
              onClick={() => {
                retryFocus.current = true;
                void load();
              }}
            >
              Retry calendar
            </Button>
          </Notice>
        )}
        {actionError && (
          <Notice tone="error">
            {actionError}
            <Button onClick={() => setActionError(null)}>Dismiss</Button>
          </Notice>
        )}
        {!!loadedData.skipped?.length && (
          <Notice tone="warning">
            {loadedData.skipped.length === 1 ? "1 event can't" : `${loadedData.skipped.length} events can't`} be shown
            here: {loadedData.skipped.map((item) => `${item.title} (${item.reason})`).join("; ")}
          </Notice>
        )}
        {overlay.subscriptions
          .filter((item) => item.visible && item.last_error)
          .map((item) => (
            <Notice key={item.id} tone="warning">
              {item.name}: {item.last_error}
              <Button onClick={() => setSourcesOpen(true)}>Manage calendars</Button>
            </Notice>
          ))}
        {weekendDays.some((date) => itemsOnDay(selectedData, overlay.occurrences, show, isoDay(date))) && (
          <p className="calendar-weekend-items">
            On the weekend:
            {weekendDays.map((date) => {
              const day = isoDay(date),
                count = itemsOnDay(selectedData, overlay.occurrences, show, day);
              return count ? (
                <button
                  type="button"
                  key={day}
                  onClick={() => {
                    setAnchor(atNoon(date));
                    setMode("day");
                  }}
                >
                  {date.toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short" })} ·{" "}
                  {count === 1 ? "1 item" : `${count} items`}
                </button>
              ) : null;
            })}
          </p>
        )}
        {loading && !data && (
          <p className="mds-hint calendar-loading" role="status">
            Loading planner calendar…
          </p>
        )}
        <div className={`planner-calendar-content mode-${mode}`}>
          {mode === "month" ? (
            <MonthView
              days={days}
              anchor={anchor}
              data={selectedData}
              overlays={overlay.occurrences}
              today={today}
              show={show}
              onDay={(day) => {
                setAnchor(atNoon(new Date(`${day}T12:00:00`)));
                setMode("day");
              }}
              onEvent={(id, key) => void openEvent(id, key)}
              onSession={(session) => void selectSession(session)}
              onOverlay={(item) => {
                setSelectedRange(null);
                setSelectedSessionId(null);
                setOverlayDetails(item);
              }}
              onEventMove={(event, day) => void moveEvent(event, day)}
              onSessionMove={moveSessionToDay}
              onTaskDrop={(taskId, day) => void dropTask(taskId, day, null)}
              onEventDelete={deleteEvent}
              onSessionDelete={(session) =>
                void sessionAction(() => api.cancelPlannerWorkSession(session.id, session.revision))
              }
            />
          ) : (
            <>
              <WeekView
                designSystem
                days={days}
                data={selectedData}
                overlays={overlay.occurrences}
                show={show}
                selectedRange={selectedRange}
                taskDragPreview={taskDragPreview}
                onEvent={(id, key) => void openEvent(id, key)}
                onSession={(session) => void selectSession(session)}
                onOverlay={(item) => {
                  setSelectedRange(null);
                  setSelectedSessionId(null);
                  setOverlayDetails(item);
                }}
                onEmptyRange={(day, start, end) => {
                  setSelectedRange({ day, startHour: start, endHour: end });
                  void newEvent(day, start, end);
                }}
                onTaskDrop={(taskId, day, hour) => void dropTask(taskId, day, hour)}
                onSessionMove={moveSession}
                onEventMove={(event, day, hour) => void moveEvent(event, day, hour)}
                onEventResize={(event, minutes, edge) => void resizeEvent(event, minutes, edge)}
                onSessionResize={resizeSession}
                onEventDelete={deleteEvent}
                onSessionCancel={(session) =>
                  void sessionAction(() => api.cancelPlannerWorkSession(session.id, session.revision))
                }
              />
              <UnscheduledTray
                designSystem
                tasks={selectedData.unscheduled_tasks}
                epics={epics}
                // A weekend anchor is not in Week view: schedule on its first visible day instead.
                onSchedule={(task) =>
                  void scheduleTask(
                    task,
                    days.some((date) => isoDay(date) === isoDay(anchor)) ? isoDay(anchor) : isoDay(days[0]),
                    9,
                  )
                }
                onDragPreview={setTaskDragPreview}
              />
            </>
          )}
        </div>
      </DesignSystemScope>
      {editor && (
        <EventEditor
          key={`${editor.series?.id ?? `new:${editor.initialStart ?? ""}:${editor.initialEnd ?? ""}`}:${editor.occurrence?.occurrence_key ?? ""}:${editor.reload ?? 0}`}
          {...editor}
          latest={editor.series ? (events.find((item) => item.id === editor.series?.id) ?? null) : null}
          epics={epics}
          onDraft={(draft) => {
            editorDraft.current = draft;
          }}
          onReload={() =>
            setEditor((open) =>
              open?.series
                ? {
                    ...open,
                    series: events.find((item) => item.id === open.series?.id) ?? open.series,
                    occurrence:
                      data?.events.find(
                        (item) =>
                          item.series_id === open.series?.id && item.occurrence_key === open.occurrence?.occurrence_key,
                      ) ?? open.occurrence,
                    reload: (open.reload ?? 0) + 1,
                  }
                : open,
            )
          }
          onClose={() =>
            void leaveEditor().then((ok) => {
              if (!ok) return;
              setEditor(null);
              setSelectedRange(null);
              returnEditorFocus();
            })
          }
          onDone={() => {
            setEditor(null);
            setSelectedRange(null);
            void load().then(returnEditorFocus);
          }}
        />
      )}
      {selectedSession && (
        <WorkSessionEditor
          key={`${selectedSession.session.id}:${selectedSession.session.revision}`}
          session={selectedSession.session}
          taskTitle={selectedSession.task_title}
          onClose={() => {
            setSelectedSessionId(null);
            returnEditorFocus();
          }}
          onReload={() => void load()}
          onDone={() => {
            setSelectedSessionId(null);
            void load().then(returnEditorFocus);
          }}
        />
      )}
      {overlayDetails && (
        <OverlayDetails
          key={`${overlayDetails.source_id}/${overlayDetails.uid}/${overlayDetails.occurrence_key}`}
          occurrence={overlayDetails}
          onImport={() => importOverlay(overlayDetails)}
          onClose={() => {
            setOverlayDetails(null);
            returnEditorFocus();
          }}
        />
      )}{" "}
      {importing && (
        <IcalImportWizard
          returnFocusRef={editorReturn}
          {...importing}
          onCancel={() => setImporting(null)}
          onDone={() => {
            setImporting(null);
            void load();
          }}
        />
      )}
      {sourcesOpen && (
        <CalendarSourcesDialog
          returnFocusRef={editorReturn}
          subscriptions={overlay.subscriptions}
          onClose={() => setSourcesOpen(false)}
          onChange={async () => {
            await refreshSubscriptions(false);
          }}
        />
      )}
      {archivesOpen && (
        <EventArchiveDialog returnFocusRef={editorReturn} onClose={() => setArchivesOpen(false)} onChange={load} />
      )}
    </div>
  );
}
