import {
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type DragEvent,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
} from "react";
import { dismissOnEscape, useDismissLayer } from "../../design-system/dismiss";
import type {
  CalendarOverlayOccurrence,
  CalendarWorkSession,
  EventOccurrence,
  PlannerCalendarRange,
  PlannerWorkSession,
  PlannerTaskStatus,
} from "../../ipc/types";
import {
  CALENDAR_END_HOUR,
  CALENDAR_MINUTES_PER_STEP,
  CALENDAR_START_HOUR,
  EVENT_DRAG,
  SESSION_DRAG,
  isoDay,
  localHour,
  timedLayout,
  visibleCalendarHours,
  type ResizeEdge,
} from "./calendarModel";
import { SubscribedMark } from "./SubscribedMark";
import { TASK_DRAG, type TaskDragPreview } from "./UnscheduledTray";
import { BOARD_TASK_DRAG, boardTaskDrag, isTaskDrag } from "./taskDrag";
import { CalendarEventTitle } from "./CalendarEventTitle";
import {
  calendarItemId,
  calendarItemLabel,
  calendarItemTitle,
  useCalendarItemKeys,
  type CalendarItem,
  type CalendarWrite,
} from "./calendarItemKeys";
import {
  DEFAULT_HOUR,
  gridKeyTarget,
  nearestWeekday,
  spokenDate,
  spokenDay,
  spokenSlot,
  spokenTime,
  type GridCell,
} from "./calendarKeys";
import { announce, usePlannerAnnouncer } from "./plannerAnnouncer";
import { viewerZone } from "./zonedTime";
import { EventMarks, markedLabel, timesFixed, UnsentMark } from "./eventMarks";
import "./calendarKeyboard.css";
import { type MessageKey, msgc, t, tc } from "../../i18n";
import { date as formatDate, time as formatTime } from "../../i18n/format";

/** A work session's line in the week grid, whole for each task status: “25 min · in progress”. */
const SESSION_LINE: Record<PlannerTaskStatus, MessageKey> = {
  new: msgc("a work session's length and its task's status", "{count} min · new"),
  blocked: msgc("a work session's length and its task's status", "{count} min · blocked"),
  "in-progress": msgc("a work session's length and its task's status", "{count} min · in progress"),
  "in-qa": msgc("a work session's length and its task's status", "{count} min · in qa"),
  done: msgc("a work session's length and its task's status", "{count} min · done"),
};

const MIN_HOUR_HEIGHT = 40;
const MIN_MULTILINE_TITLE_HEIGHT = 34;
const HOURS = visibleCalendarHours();
const hourLabel = (hour: number) => {
  const whole = Math.floor(hour),
    minutes = Math.round((hour - whole) * 60);
  return formatTime(new Date(2020, 0, 1, whole, minutes), {
    hour: "numeric",
    minute: minutes ? "2-digit" : undefined,
  });
};
type SelectedRange = { day: string; startHour: number; endHour: number };
type ContextTarget = ({ kind: "event"; event: EventOccurrence } | { kind: "session"; session: PlannerWorkSession }) & {
  x: number;
  y: number;
  /** Opened with Delete or Backspace: the item the focus returns to, and what it was called. */
  keyboard?: { item: HTMLElement; title: string; cell: GridCell };
};
type ItemKeys = ReturnType<typeof useCalendarItemKeys>["onKeyDown"];
const cellName = (cell: GridCell) => `${cell.day}|${cell.hour ?? "all-day"}`;
type DropPreview = {
  targetDay: string;
  targetHour: number | null;
  label: string;
  color: string;
  durationHours: number;
  grabOffsetHours?: number;
};

export function WeekView({
  days,
  data,
  overlays,
  show,
  selectedRange,
  taskDragPreview,
  designSystem = false,
  weekdaysOnly,
  onNavigate,
  onEvent,
  onSession,
  onOverlay,
  onEmptyRange,
  onTaskDrop,
  onSessionMove,
  onEventMove,
  onEventResize,
  onSessionResize,
  onEventDelete,
  onSessionCancel,
}: {
  days: Date[];
  data: PlannerCalendarRange;
  overlays: CalendarOverlayOccurrence[];
  show: { events: boolean; sessions: boolean; due: boolean };
  selectedRange: SelectedRange | null;
  taskDragPreview?: TaskDragPreview | null;
  designSystem?: boolean;
  /** The grid shows Monday to Friday, so the arrow keys skip the weekend. Week view, by default. */
  weekdaysOnly?: boolean;
  /** Shows the days around `day`: the arrow keys and a keyboard move can leave the days on screen. */
  onNavigate?(day: string): void;
  onEvent(id: string, key: string): void;
  onSession(session: PlannerWorkSession): void;
  onOverlay(item: CalendarOverlayOccurrence): void;
  /** A new event over these hours, or lasting all day. */
  onEmptyRange(day: string, startHour: number, endHour: number, allDay?: boolean): void;
  onTaskDrop(taskId: string, day: string, hour: number | null): void;
  onSessionMove(session: PlannerWorkSession, day: string, hour: number | null): CalendarWrite;
  onEventMove(event: EventOccurrence, day: string, hour: number | null): CalendarWrite;
  onEventResize(event: EventOccurrence, minutes: number, edge?: ResizeEdge): void;
  onSessionResize(session: PlannerWorkSession, minutes: number, edge?: ResizeEdge): void;
  onEventDelete(event: EventOccurrence): CalendarWrite;
  onSessionCancel(session: PlannerWorkSession): CalendarWrite;
}) {
  const eventMark = useContext(EventMarks);
  const [selecting, setSelecting] = useState<{ day: string; startHour: number; currentHour: number } | null>(null),
    [displayRange, setDisplayRange] = useState(selectedRange),
    [now, setNow] = useState(() => new Date()),
    [hourHeight, setHourHeight] = useState(MIN_HOUR_HEIGHT),
    [contextTarget, setContextTarget] = useState<ContextTarget | null>(null),
    [dropPreview, setDropPreview] = useState<DropPreview | null>(null),
    // The grid is one stop for Tab: this cell is it, and the arrow keys move it.
    [cell, setCell] = useState<GridCell>({ day: "", hour: DEFAULT_HOUR }),
    // The hour a Shift+Arrow selection started at: Enter makes an event from there to the focused hour.
    [extendFrom, setExtendFrom] = useState<number | null>(null);
  usePlannerAnnouncer();
  const wrapRef = useRef<HTMLDivElement>(null),
    headRef = useRef<HTMLDivElement>(null),
    allDayRef = useRef<HTMLDivElement>(null),
    dragPreview = useRef<DropPreview | null>(null);
  useEffect(() => {
    let timer: number;
    const update = () => {
      const current = new Date();
      setNow(current);
      window.clearTimeout(timer);
      timer = window.setTimeout(update, 60000 - (current.getTime() % 60000));
    };
    const visible = () => {
      if (document.visibilityState === "visible") update();
    };
    update();
    window.addEventListener("focus", update);
    document.addEventListener("visibilitychange", visible);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("focus", update);
      document.removeEventListener("visibilitychange", visible);
    };
  }, []);
  useEffect(() => {
    const cancel = () => setSelecting(null);
    window.addEventListener("mouseup", cancel);
    window.addEventListener("blur", cancel);
    return () => {
      window.removeEventListener("mouseup", cancel);
      window.removeEventListener("blur", cancel);
    };
  }, []);
  useEffect(() => setDisplayRange(selectedRange), [selectedRange]);
  useEffect(() => {
    if (!displayRange) return;
    const clear = (event: globalThis.MouseEvent) => {
      if (event.target instanceof Element && !event.target.closest(".planner-hour-cell[data-selecting=true]"))
        setDisplayRange(null);
    };
    document.addEventListener("mousedown", clear, true);
    return () => document.removeEventListener("mousedown", clear, true);
  }, [displayRange]);
  const contextMenu = useRef<HTMLDivElement>(null);
  useDismissLayer({
    open: !!contextTarget,
    inside: () => [contextMenu.current],
    onDismiss: (reason) => {
      const back = contextTarget?.keyboard?.item;
      setContextTarget(null);
      if (reason === "escape" && back?.isConnected) back.focus();
    },
  });
  // The Delete menu takes the focus when a key opened it.
  useEffect(() => {
    if (contextTarget?.keyboard) contextMenu.current?.querySelector("button")?.focus();
  }, [contextTarget]);
  useEffect(() => {
    if (!contextTarget) return;
    const close = () => setContextTarget(null);
    window.addEventListener("blur", close);
    return () => window.removeEventListener("blur", close);
  }, [contextTarget]);
  useEffect(() => {
    const clear = () => {
      dragPreview.current = null;
      setDropPreview(null);
    };
    window.addEventListener("dragend", clear);
    window.addEventListener("drop", clear);
    return () => {
      window.removeEventListener("dragend", clear);
      window.removeEventListener("drop", clear);
    };
  }, []);
  useEffect(() => {
    const update = () => {
      const wrap = wrapRef.current,
        head = headRef.current,
        allDay = allDayRef.current;
      if (!wrap || !head || !allDay) return;
      setHourHeight(
        Math.max(
          MIN_HOUR_HEIGHT,
          Math.floor((wrap.clientHeight - head.offsetHeight - allDay.offsetHeight) / HOURS.length),
        ),
      );
      // A cell scrolled to by the keyboard stops below the pinned rows instead of under them.
      wrap.style.setProperty("--planner-pinned-height", `${head.offsetHeight + allDay.offsetHeight}px`);
    };
    update();
    const observer = new ResizeObserver(update);
    if (wrapRef.current) observer.observe(wrapRef.current);
    if (allDayRef.current) observer.observe(allDayRef.current);
    return () => observer.disconnect();
  }, []);
  const drop = (event: DragEvent, day: string, hour: number | null) => {
    event.preventDefault();
    event.stopPropagation();
    const task = event.dataTransfer.getData(TASK_DRAG) || event.dataTransfer.getData(BOARD_TASK_DRAG),
      sessionId = event.dataTransfer.getData(SESSION_DRAG),
      eventKey = event.dataTransfer.getData(EVENT_DRAG);
    if (task) onTaskDrop(task, day, hour);
    else if (sessionId) {
      const session = data.work_sessions.find((item) => item.session.id === sessionId)?.session;
      if (session) onSessionMove(session, day, hour);
    } else if (eventKey) {
      try {
        const key = JSON.parse(eventKey) as { seriesId: string; occurrenceKey: string };
        const occurrence = data.events.find(
          (item) => item.series_id === key.seriesId && item.occurrence_key === key.occurrenceKey,
        );
        if (occurrence) onEventMove(occurrence, day, hour);
      } catch {
        /* Ignore invalid external drag data. */
      }
    }
    dragPreview.current = null;
    setDropPreview(null);
  };
  const previewDrop = (event: DragEvent, day: string, hour: number | null) => {
    event.preventDefault();
    const taskPreview = taskDragPreview ?? boardTaskDrag(event.dataTransfer.types);
    // A task (from Open tasks or a Board card) is copied into the calendar as a work session.
    if (isTaskDrag(event.dataTransfer.types, TASK_DRAG)) event.dataTransfer.dropEffect = "copy";
    setDropPreview((current) => ({
      ...(taskPreview
        ? { label: taskPreview.label, color: taskPreview.color, durationHours: taskPreview.durationHours }
        : (current ?? { label: t("New work session"), color: "var(--accent)", durationHours: 1 })),
      targetDay: day,
      targetHour: hour,
    }));
  };
  const hourAtPointer = (event: DragEvent<HTMLDivElement>) => {
    const taskPreview = taskDragPreview ?? boardTaskDrag(event.dataTransfer.types);
    const rect = event.currentTarget.getBoundingClientRect(),
      renderedHourHeight = rect.height / HOURS.length || hourHeight,
      raw =
        CALENDAR_START_HOUR +
        (event.clientY - rect.top) / renderedHourHeight -
        (taskPreview ? taskPreview.grabOffsetPx / renderedHourHeight : (dragPreview.current?.grabOffsetHours ?? 0)),
      duration = taskPreview?.durationHours ?? dragPreview.current?.durationHours ?? 1;
    return Math.max(
      CALENDAR_START_HOUR,
      Math.min(CALENDAR_END_HOUR - Math.min(duration, HOURS.length), Math.round(raw * 4) / 4),
    );
  };
  const offHoursTitle = (item: ReturnType<typeof timedLayout>[number]) =>
    item.event?.title ?? item.overlay?.title ?? (item.session ? `◷ ${item.session.task_title}` : "");
  const openOffHours = (item: ReturnType<typeof timedLayout>[number]) => {
    if (item.event) onEvent(item.event.series_id, item.event.occurrence_key);
    else if (item.overlay) onOverlay(item.overlay);
    else if (item.session) onSession(item.session.session);
  };
  const currentDay = isoDay(now),
    currentHour = now.getHours() + now.getMinutes() / 60,
    showNow =
      days.some((day) => isoDay(day) === currentDay) &&
      currentHour >= CALENDAR_START_HOUR &&
      currentHour < CALENDAR_END_HOUR,
    nowTop = (currentHour - CALENDAR_START_HOUR) * hourHeight,
    currentTime = formatTime(now, { hour: "numeric", minute: "2-digit" });
  const gridStyle = {
    "--planner-hour-height": `${hourHeight}px`,
    "--planner-grid-height": `${HOURS.length * hourHeight}px`,
  } as CSSProperties;
  const dayIds = useMemo(() => days.map(isoDay), [days]),
    skipWeekend = weekdaysOnly ?? days.length > 1,
    // The focused cell's day, or today, or the first day shown when the view moved away from it.
    activeDay = dayIds.includes(cell.day) ? cell.day : dayIds.includes(currentDay) ? currentDay : (dayIds[0] ?? ""),
    focused: GridCell = { day: activeDay, hour: cell.hour };
  const cellElement = (at: GridCell) =>
    wrapRef.current?.querySelector<HTMLElement>(`[data-cell="${cellName(at)}"]`) ?? null;
  /** Set when the focused cell is about to be drawn, perhaps on another day or week. */
  const cellFocus = useRef(false);
  useLayoutEffect(() => {
    if (!cellFocus.current) return;
    const element = cellElement(focused);
    if (!element) return;
    element.focus();
    cellFocus.current = false;
  });
  /** Moves the grid's focus to a cell; the view follows when its day isn't on screen. */
  const focusCell = (next: GridCell, extend: number | null = null) => {
    setCell(next);
    setExtendFrom(extend);
    cellFocus.current = true;
    // A day that isn't on screen takes the focus once the view has followed.
    if (!dayIds.includes(next.day)) return onNavigate?.(next.day);
    cellElement(next)?.focus();
    cellFocus.current = false;
  };
  const createAt = (at: GridCell) => {
    if (at.hour === null) return onEmptyRange(at.day, DEFAULT_HOUR, DEFAULT_HOUR + 1, true);
    const from = Math.min(extendFrom ?? at.hour, at.hour),
      to = Math.max(extendFrom ?? at.hour, at.hour) + 1;
    setExtendFrom(null);
    onEmptyRange(at.day, from, to);
  };
  const onCellKey = (event: KeyboardEvent<HTMLElement>, at: GridCell) => {
    if (event.target !== event.currentTarget || event.altKey || event.metaKey || event.ctrlKey) return;
    const key = event.key.length === 1 ? event.key.toLowerCase() : event.key;
    if (key === "t") {
      event.preventDefault();
      const today = isoDay(new Date());
      return focusCell({ day: skipWeekend ? nearestWeekday(today) : today, hour: at.hour });
    }
    if (key === "n" || (at.hour === null && (key === "Enter" || key === " "))) {
      event.preventDefault();
      return createAt(at);
    }
    if (key === "Escape" && extendFrom !== null) {
      event.preventDefault();
      event.stopPropagation();
      setExtendFrom(null);
      return announce(t("Selection cleared."));
    }
    if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End"].includes(key)) return;
    // Handled even at an edge, so the page doesn't scroll instead.
    event.preventDefault();
    const target = gridKeyTarget(at, event, skipWeekend);
    if (!target) return;
    const extending = event.shiftKey && (key === "ArrowUp" || key === "ArrowDown");
    if (!extending) return focusCell(target);
    // Shift+Up and Shift+Down stretch the selection, like dragging over the hours.
    if (at.hour === null || target.hour === null) return;
    const from = extendFrom ?? at.hour;
    focusCell(target, from);
    announce(
      t("Selected {spokenSlot}.", {
        spokenSlot: spokenSlot(at.day, Math.min(from, target.hour), Math.max(from, target.hour) + 1),
      }),
    );
  };
  const itemKeys = useCalendarItemKeys({
    root: wrapRef,
    data,
    days: dayIds,
    weekdaysOnly: skipWeekend,
    vertical: "time",
    onEventMove,
    onSessionMove,
    onNavigate,
    onDelete: (item, element) => {
      if (item.kind === "overlay") return;
      const box = element.getBoundingClientRect(),
        when = item.kind === "event" ? item.event : item.session.session,
        at = {
          x: box.left,
          y: box.bottom,
          keyboard: {
            item: element,
            title: calendarItemTitle(item),
            cell: {
              day: activeDay,
              hour: when.all_day
                ? null
                : Math.min(
                    CALENDAR_END_HOUR - 1,
                    Math.max(CALENDAR_START_HOUR, Math.floor(localHour(when.start_value, viewerZone()))),
                  ),
            },
          },
        };
      setContextTarget(
        item.kind === "event"
          ? { kind: "event", event: item.event, ...at }
          : { kind: "session", session: item.session.session, ...at },
      );
    },
    fallback: () => cellElement(focused),
  });
  const escapeTo = (at: GridCell) => () => focusCell(at);
  const confirmDelete = (target: ContextTarget) => {
    setContextTarget(null);
    const written = target.kind === "event" ? onEventDelete(target.event) : onSessionCancel(target.session),
      from = target.keyboard;
    if (!from) return;
    // The item is about to go: the focus waits in its cell.
    focusCell(from.cell);
    void Promise.resolve(written).then((ok) => {
      if (ok !== false)
        announce(
          target.kind === "event" && target.event.recurring
            ? t("{title} deleted. Only this occurrence was deleted.", { title: from.title })
            : t("{title} deleted.", { title: from.title }),
        );
    });
  };
  const gridLabel =
    dayIds.length > 1
      ? t("Calendar, {from} to {to}", { from: spokenDay(dayIds[0]), to: spokenDate(dayIds.at(-1)!) })
      : t("Calendar, {day}", { day: spokenDate(dayIds[0] ?? currentDay) });
  return (
    <>
      <div className="planner-week-wrap" ref={wrapRef} style={gridStyle} role="grid" aria-label={gridLabel}>
        {/** biome-ignore lint/a11y/useFocusableInteractive: a11y baseline */}
        <div className="planner-week-head" ref={headRef} role="row">
          {/** biome-ignore lint/a11y/useFocusableInteractive: a11y baseline */}
          <div role="columnheader" aria-label={t("Time")} />
          {days.map((date) => {
            const day = isoDay(date);
            return (
              // biome-ignore lint/a11y/useFocusableInteractive: a11y baseline
              <div
                className={day === currentDay ? "today" : ""}
                key={day}
                role="columnheader"
                aria-label={
                  day === currentDay ? t("Today, {spokenDate}", { spokenDate: spokenDate(day) }) : spokenDate(day)
                }
              >
                <strong>{formatDate(date, { weekday: "short" })}</strong>
                <span>{date.getDate()}</span>
              </div>
            );
          })}
        </div>
        {/** biome-ignore lint/a11y/useFocusableInteractive: a11y baseline */}
        <div className="planner-all-day" ref={allDayRef} role="row">
          {/** biome-ignore lint/a11y/useFocusableInteractive: a11y baseline */}
          <div className="planner-time-label" role="rowheader">
            {t("All day")}
          </div>
          {days.map((date) => {
            const day = isoDay(date),
              events = show.events
                ? data.events.filter((item) => item.all_day && item.start_value <= day && item.end_value > day)
                : [],
              external = overlays.filter((item) => item.all_day && item.start_value <= day && item.end_value > day),
              sessions = show.sessions
                ? data.work_sessions.filter(
                    (item) => item.session.all_day && item.session.start_value <= day && item.session.end_value > day,
                  )
                : [],
              due = show.due ? data.due_markers.filter((item) => item.date === day) : [];
            return (
              <div
                className="planner-all-day-cell"
                key={day}
                role="gridcell"
                aria-label={t("All day, {spokenDate}", { spokenDate: spokenDate(day) })}
                aria-selected={day === activeDay && focused.hour === null}
                data-cell={cellName({ day, hour: null })}
                tabIndex={day === activeDay && focused.hour === null ? 0 : -1}
                onKeyDown={(event) => onCellKey(event, { day, hour: null })}
                onFocusCapture={(event) =>
                  setCell((at) =>
                    event.target === event.currentTarget
                      ? at.day === day && at.hour === null
                        ? at
                        : { day, hour: null }
                      : at.day === day
                        ? at
                        : { ...at, day },
                  )
                }
                onDragOver={(event) => previewDrop(event, day, null)}
                onDrop={(event) => drop(event, day, null)}
              >
                {due.map((marker) => (
                  <span className="planner-due" key={marker.task_id}>
                    ◆ {marker.title}
                  </span>
                ))}
                {dropPreview?.targetDay === day && dropPreview.targetHour === null && (
                  <span
                    className="planner-all-day-drop-preview"
                    style={{ "--preview-color": dropPreview.color } as CSSProperties}
                  >
                    ↳ {dropPreview.label}
                  </span>
                )}
                {events.map((event) => (
                  <button
                    type="button"
                    className="planner-event-chip"
                    draggable
                    style={{ borderColor: event.color ?? "var(--accent)" }}
                    key={`${event.series_id}:${event.occurrence_key}`}
                    aria-label={markedLabel(calendarItemLabel({ kind: "event", event }), eventMark(event.series_id))}
                    data-item-id={calendarItemId({ kind: "event", event })}
                    tabIndex={day === activeDay ? 0 : -1}
                    onKeyDown={(key) =>
                      itemKeys.onKeyDown(key, { kind: "event", event }, { escape: escapeTo({ day, hour: null }) })
                    }
                    onDragStart={(drag) => {
                      drag.dataTransfer.setData(
                        EVENT_DRAG,
                        JSON.stringify({ seriesId: event.series_id, occurrenceKey: event.occurrence_key }),
                      );
                      drag.dataTransfer.effectAllowed = "move";
                      setDropPreview({
                        targetDay: day,
                        targetHour: null,
                        label: event.title,
                        color: event.color ?? "var(--accent)",
                        durationHours: 1,
                      });
                    }}
                    onContextMenu={(menu) => {
                      menu.preventDefault();
                      setContextTarget({ kind: "event", event, x: menu.clientX, y: menu.clientY });
                    }}
                    onClick={() => onEvent(event.series_id, event.occurrence_key)}
                  >
                    <span className="planner-card-title">{event.title}</span>
                    <UnsentMark mark={eventMark(event.series_id)} />
                  </button>
                ))}
                {external.map((item) => (
                  <button
                    type="button"
                    className="planner-event-chip read-only"
                    title={tc("a subscribed event and its calendar", "{title} · {source}", {
                      title: item.title,
                      source: item.source_name,
                    })}
                    style={{ borderColor: item.color ?? "var(--muted)" }}
                    key={`${item.source_id}:${item.uid}:${item.occurrence_key}`}
                    aria-label={calendarItemLabel({ kind: "overlay", overlay: item })}
                    data-item-id={calendarItemId({ kind: "overlay", overlay: item })}
                    tabIndex={day === activeDay ? 0 : -1}
                    onKeyDown={(key) =>
                      itemKeys.onKeyDown(
                        key,
                        { kind: "overlay", overlay: item },
                        { escape: escapeTo({ day, hour: null }) },
                      )
                    }
                    onClick={() => onOverlay(item)}
                  >
                    <span className="planner-card-title">{item.title}</span>
                    <SubscribedMark />
                  </button>
                ))}
                {sessions.map((item) => (
                  <SessionChip
                    key={item.session.id}
                    item={item}
                    tabbable={day === activeDay}
                    onItemKey={(key) =>
                      itemKeys.onKeyDown(
                        key,
                        { kind: "session", session: item },
                        { escape: escapeTo({ day, hour: null }) },
                      )
                    }
                    onDragStart={() =>
                      setDropPreview({
                        targetDay: day,
                        targetHour: null,
                        label: `◷ ${item.task_title}`,
                        color: item.color ?? "var(--accent)",
                        durationHours: 1,
                      })
                    }
                    onMenu={(event, session) =>
                      setContextTarget({ kind: "session", session, x: event.clientX, y: event.clientY })
                    }
                    onSelect={onSession}
                  />
                ))}
              </div>
            );
          })}
        </div>
        {/** biome-ignore lint/a11y/useFocusableInteractive: a11y baseline */}
        <div className="planner-time-scroll" role="row">
          {showNow && <div className="planner-now-line" aria-hidden="true" style={{ top: nowTop }} />}
          {/** biome-ignore lint/a11y/useFocusableInteractive: a11y baseline */}
          <div className="planner-hours" role="rowheader" aria-label={t("Hours")}>
            {showNow && (
              <time
                className="planner-now-label"
                dateTime={now.toISOString()}
                role="img"
                aria-label={t("Current time {currentTime}", { currentTime })}
                style={{ top: nowTop }}
              >
                {currentTime}
              </time>
            )}
            {HOURS.map((hour) => (
              <div key={hour}>{hour === CALENDAR_START_HOUR ? "" : hourLabel(hour)}</div>
            ))}
          </div>
          {days.map((date) => {
            const day = isoDay(date),
              all = timedLayout(show.events ? data.events : [], show.sessions ? data.work_sessions : [], day, overlays),
              items = all.filter((item) => item.end > CALENDAR_START_HOUR && item.start < CALENDAR_END_HOUR),
              // Items wholly outside the visible hours get a chip at the top or bottom instead.
              earlier = all.filter((item) => item.end <= CALENDAR_START_HOUR && item.start < CALENDAR_START_HOUR),
              later = all.filter((item) => item.start >= CALENDAR_END_HOUR),
              active =
                selecting?.day === day
                  ? {
                      start: Math.min(selecting.startHour, selecting.currentHour),
                      end: Math.max(selecting.startHour, selecting.currentHour) + 1,
                    }
                  : extendFrom !== null && activeDay === day && focused.hour !== null
                    ? { start: Math.min(extendFrom, focused.hour), end: Math.max(extendFrom, focused.hour) + 1 }
                    : displayRange?.day === day
                      ? { start: displayRange.startHour, end: displayRange.endHour }
                      : null;
            return (
              // biome-ignore lint/a11y/useFocusableInteractive: a11y baseline
              <div
                className="planner-time-day"
                key={day}
                role="gridcell"
                aria-label={spokenDate(day)}
                aria-selected={day === activeDay && focused.hour !== null}
                onFocusCapture={() => setCell((at) => (at.day === day ? at : { ...at, day }))}
                onDragOver={(event) => previewDrop(event, day, hourAtPointer(event))}
                onDrop={(event) => drop(event, day, hourAtPointer(event))}
              >
                {HOURS.map((hour) => (
                  <button
                    type="button"
                    className="planner-hour-cell"
                    onClick={(event) => {
                      // A click made with Enter or Space: the pointer selects by pressing and releasing.
                      if (event.detail === 0) createAt({ day, hour });
                    }}
                    aria-label={t("Create event {spokenDate} {hourLabel}", {
                      spokenDate: spokenDate(day),
                      hourLabel: hourLabel(hour),
                    })}
                    data-cell={cellName({ day, hour })}
                    tabIndex={day === activeDay && focused.hour === hour ? 0 : -1}
                    onKeyDown={(event) => onCellKey(event, { day, hour })}
                    onFocus={() => setCell((at) => (at.day === day && at.hour === hour ? at : { day, hour }))}
                    onBlur={() => {
                      // A selection ends when the focus leaves it by anything but its own Shift+Arrow.
                      if (!cellFocus.current) setExtendFrom(null);
                    }}
                    key={hour}
                    data-selecting={active && hour >= active.start && hour < active.end ? "true" : undefined}
                    onMouseDown={(event) => {
                      if (event.button === 0) setSelecting({ day, startHour: hour, currentHour: hour });
                    }}
                    onMouseEnter={(event: MouseEvent<HTMLButtonElement>) => {
                      if (event.buttons === 1 && selecting?.day === day)
                        setSelecting((current) => (current ? { ...current, currentHour: hour } : null));
                    }}
                    onMouseUp={(event) => {
                      event.stopPropagation();
                      if (!selecting || selecting.day !== day) return;
                      const start = Math.min(selecting.startHour, hour),
                        end = Math.max(selecting.startHour, hour) + 1;
                      setSelecting(null);
                      onEmptyRange(day, start, end);
                    }}
                  />
                ))}
                {dropPreview?.targetDay === day && dropPreview.targetHour !== null && (
                  <div
                    className="planner-week-drop-preview"
                    aria-hidden
                    style={
                      {
                        top: (dropPreview.targetHour - CALENDAR_START_HOUR) * hourHeight,
                        height: Math.max(hourHeight / 4, dropPreview.durationHours * hourHeight),
                        "--preview-color": dropPreview.color,
                      } as CSSProperties
                    }
                  >
                    <strong>{dropPreview.label}</strong>
                    <span>{hourLabel(dropPreview.targetHour)}</span>
                  </div>
                )}
                {[
                  ["earlier", earlier],
                  ["later", later],
                ].map(([edge, hidden]) =>
                  (hidden as typeof all).length ? (
                    <div className={`planner-off-hours ${edge}`} key={edge as string}>
                      {(hidden as typeof all).map((item) => (
                        <button
                          type="button"
                          key={item.id}
                          tabIndex={day === activeDay ? 0 : -1}
                          aria-label={t("{offHoursTitle} at {hourLabel}, outside the visible hours", {
                            offHoursTitle: offHoursTitle(item),
                            hourLabel: hourLabel(item.start),
                          })}
                          onClick={() => openOffHours(item)}
                        >
                          {edge === "earlier" ? "↑" : "↓"} {hourLabel(item.start)} {offHoursTitle(item)}
                        </button>
                      ))}
                    </div>
                  ) : null,
                )}
                {items.map((item) => (
                  <TimedItem
                    key={item.id}
                    item={item}
                    hourHeight={hourHeight}
                    designSystem={designSystem}
                    tabbable={day === activeDay}
                    onItemKey={itemKeys.onKeyDown}
                    onEscape={escapeTo({
                      day,
                      hour: Math.min(CALENDAR_END_HOUR - 1, Math.max(CALENDAR_START_HOUR, Math.floor(item.start))),
                    })}
                    onEvent={onEvent}
                    onSession={onSession}
                    onOverlay={onOverlay}
                    onDragPreviewStart={(preview) => {
                      dragPreview.current = { ...preview, targetDay: day, targetHour: item.start };
                      setDropPreview(dragPreview.current);
                    }}
                    onEventResize={onEventResize}
                    onSessionResize={onSessionResize}
                    onEventMenu={(event, item) =>
                      setContextTarget({ kind: "event", event: item, x: event.clientX, y: event.clientY })
                    }
                    onSessionMenu={(event, session) =>
                      setContextTarget({ kind: "session", session, x: event.clientX, y: event.clientY })
                    }
                  />
                ))}
              </div>
            );
          })}
        </div>
      </div>
      {contextTarget && (
        <div
          ref={contextMenu}
          className="planner-session-menu"
          role="menu"
          aria-label={
            contextTarget.keyboard ? t("Delete {title}?", { title: contextTarget.keyboard.title }) : t("Actions")
          }
          style={{ left: contextTarget.x, top: contextTarget.y }}
          onClick={(event) => event.stopPropagation()}
          onKeyDown={(event) => {
            // Tab would leave the menu open behind the focus: it closes it, like Escape.
            if (event.key === "Tab") {
              event.preventDefault();
              const back = contextTarget.keyboard?.item;
              setContextTarget(null);
              if (back?.isConnected) back.focus();
            } else dismissOnEscape(event);
          }}
        >
          <button type="button" role="menuitem" onClick={() => confirmDelete(contextTarget)}>
            {t("Delete")}
          </button>
        </div>
      )}
    </>
  );
}

function SessionChip({
  item,
  tabbable,
  onItemKey,
  onDragStart,
  onMenu,
  onSelect,
}: {
  item: CalendarWorkSession;
  tabbable: boolean;
  /** The keys every calendar item shares. True when the key was used. */
  onItemKey(event: KeyboardEvent<HTMLElement>): boolean;
  onDragStart(): void;
  onMenu(event: MouseEvent, session: PlannerWorkSession): void;
  onSelect(session: PlannerWorkSession): void;
}) {
  return (
    <span
      className={`planner-session-chip status-${item.task_status}`}
      role="button"
      tabIndex={tabbable ? 0 : -1}
      aria-label={calendarItemLabel({ kind: "session", session: item })}
      data-item-id={calendarItemId({ kind: "session", session: item })}
      draggable
      onDragStart={(event) => {
        event.dataTransfer.setData(SESSION_DRAG, item.session.id);
        event.dataTransfer.effectAllowed = "move";
        onDragStart();
      }}
      onContextMenu={(event) => {
        event.preventDefault();
        onMenu(event, item.session);
      }}
      onClick={() => onSelect(item.session)}
      onKeyDown={(event) => {
        if (onItemKey(event)) return;
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          onSelect(item.session);
        }
      }}
      style={{ borderColor: item.color ?? "var(--accent)" }}
    >
      <span>◷ {item.task_title}</span>
    </span>
  );
}

function TimedItem({
  item,
  designSystem,
  tabbable,
  onItemKey,
  onEscape,
  hourHeight,
  onEvent,
  onSession,
  onOverlay,
  onDragPreviewStart,
  onEventResize,
  onSessionResize,
  onEventMenu,
  onSessionMenu,
}: {
  item: ReturnType<typeof timedLayout>[number];
  designSystem: boolean;
  /** In the focused day: Tab reaches the items of one day at a time. */
  tabbable: boolean;
  onItemKey: ItemKeys;
  /** Escape goes back to the cell the item starts in. */
  onEscape(): void;
  hourHeight: number;
  onEvent(id: string, key: string): void;
  onSession(session: PlannerWorkSession): void;
  onOverlay(item: CalendarOverlayOccurrence): void;
  onDragPreviewStart(preview: Omit<DropPreview, "targetDay" | "targetHour">): void;
  onEventResize(event: EventOccurrence, minutes: number, edge?: ResizeEdge): void;
  onSessionResize(session: PlannerWorkSession, minutes: number, edge?: ResizeEdge): void;
  onEventMenu(event: MouseEvent, item: EventOccurrence): void;
  onSessionMenu(event: MouseEvent, session: PlannerWorkSession): void;
}) {
  const eventMark = useContext(EventMarks);
  const [resize, setResize] = useState<{ edge: ResizeEdge; delta: number } | null>(null),
    resizeStart = useRef<{ y: number; pixelsPerHour: number; edge: ResizeEdge } | null>(null),
    // dragstart fires on the draggable block, never on the handle, and pointercancel can clear
    // resizeStart before it: remember where the press began instead.
    pressedOnHandle = useRef(false);
  const notePress = (event: PointerEvent<HTMLElement>) => {
    pressedOnHandle.current = !!(event.target as Element).closest(".planner-resize-handle");
  };
  const start = item.start + (resize?.edge === "start" ? resize.delta / 60 : 0),
    end = item.end + (resize?.edge === "end" ? resize.delta / 60 : 0),
    visibleStart = Math.max(start, CALENDAR_START_HOUR),
    visibleEnd = Math.min(end, CALENDAR_END_HOUR),
    height = Math.max(hourHeight / 4, (visibleEnd - visibleStart) * hourHeight),
    style = {
      top: (visibleStart - CALENDAR_START_HOUR) * hourHeight,
      left: `calc(${(item.column / item.columns) * 100}% + 2px)`,
      width: `calc(${100 / item.columns}% - 4px)`,
      height,
      "--event-padding-y": height < 24 ? "0px" : "4px",
      "--item-color": item.event?.color ?? item.overlay?.color ?? item.session?.color ?? "var(--accent)",
    } as CSSProperties;
  // Keep at least 15 minutes, and only grow up to the visible hours. An item that already
  // reaches outside them must not be shrunk just because an edge was pressed or extended.
  const clampDelta = (delta: number, edge: ResizeEdge) =>
    edge === "start"
      ? Math.min(
          (item.end - item.start) * 60 - 15,
          Math.max(Math.min(0, (CALENDAR_START_HOUR - item.start) * 60), delta),
        )
      : Math.max(15 - (item.end - item.start) * 60, Math.min(Math.max(0, (CALENDAR_END_HOUR - item.end) * 60), delta));
  /** Resizes by as much of `delta` as fits, and returns that many minutes. */
  const commitResize = (delta: number, edge: ResizeEdge) => {
    delta = clampDelta(delta, edge);
    if (delta && item.event) onEventResize(item.event, delta, edge);
    else if (delta && item.session) onSessionResize(item.session.session, delta, edge);
    return delta;
  };
  const title =
      item.event?.title ??
      item.session?.task_title ??
      item.overlay?.title ??
      tc("a calendar item without a title", "calendar item"),
    tabIndex = tabbable ? 0 : -1;
  /** The keys every calendar item shares; Shift+Alt+Up and Down move the end, like its lower handle. */
  const sharedKeys = (event: KeyboardEvent<HTMLElement>, target: CalendarItem) =>
    onItemKey(event, target, {
      escape: onEscape,
      // An edge cut at midnight is not the item's real end.
      resizeEnd: item.continues
        ? undefined
        : (minutes) => {
            const applied = commitResize(minutes, "end");
            return applied ? item.end + applied / 60 : null;
          },
    });
  const pointerDelta = (y: number) => {
    const origin = resizeStart.current!;
    return clampDelta(Math.round((y - origin.y) / (origin.pixelsPerHour / 4)) * CALENDAR_MINUTES_PER_STEP, origin.edge);
  };
  // No handle where the planner would refuse the change: a read-only synced event says why when
  // it is dragged or opened instead.
  const handle =
    item.kind !== "overlay" && !(item.event && timesFixed(eventMark(item.event.series_id), item.event))
      ? (["start", "end"] as const)
          // An edge cut at midnight is not the item's real start or end.
          .filter((edge) => (edge === "start" ? !item.continued : !item.continues))
          .map((edge) => (
            <span
              key={edge}
              className={`planner-resize-handle resize-${edge}`}
              role="button"
              tabIndex={tabIndex}
              draggable={false}
              aria-label={
                edge === "start"
                  ? t("Resize {title} start in 15 minute steps", { title })
                  : t("Resize {title} end in 15 minute steps", { title })
              }
              onPointerDown={(event: PointerEvent<HTMLSpanElement>) => {
                if (event.button !== 0) return;
                event.preventDefault();
                event.stopPropagation();
                const day = event.currentTarget.closest(".planner-time-day")!;
                resizeStart.current = {
                  y: event.clientY,
                  edge,
                  pixelsPerHour: day.getBoundingClientRect().height / HOURS.length || hourHeight,
                };
                setResize({ edge, delta: 0 });
                event.currentTarget.setPointerCapture(event.pointerId);
              }}
              onPointerMove={(event: PointerEvent<HTMLSpanElement>) => {
                if (resizeStart.current) setResize({ edge, delta: pointerDelta(event.clientY) });
              }}
              onPointerUp={(event: PointerEvent<HTMLSpanElement>) => {
                event.preventDefault();
                event.stopPropagation();
                if (!resizeStart.current) return;
                const delta = pointerDelta(event.clientY);
                resizeStart.current = null;
                setResize(null);
                commitResize(delta, edge);
              }}
              onPointerCancel={() => {
                resizeStart.current = null;
                setResize(null);
              }}
              onLostPointerCapture={() => {
                resizeStart.current = null;
                setResize(null);
              }}
              onClick={(event: MouseEvent<HTMLSpanElement>) => event.stopPropagation()}
              onKeyDown={(event: KeyboardEvent<HTMLSpanElement>) => {
                if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
                event.preventDefault();
                event.stopPropagation();
                const applied = commitResize(
                  event.key === "ArrowUp" ? -CALENDAR_MINUTES_PER_STEP : CALENDAR_MINUTES_PER_STEP,
                  edge,
                );
                announce(
                  !applied
                    ? edge === "start"
                      ? t("Can't move the start of {title} any further.", { title })
                      : t("Can't move the end of {title} any further.", { title })
                    : edge === "start"
                      ? t("{title} now starts at {time}.", { title, time: spokenTime(item.start + applied / 60) })
                      : t("{title} now ends at {time}.", { title, time: spokenTime(item.end + applied / 60) }),
                );
              }}
            />
          ))
      : null;
  const grabOffsetHours = (drag: DragEvent<HTMLDivElement>) => {
    const rect = drag.currentTarget.getBoundingClientRect(),
      day = drag.currentTarget.closest(".planner-time-day")!,
      pixelsPerHour = day.getBoundingClientRect().height / HOURS.length || hourHeight;
    return Math.max(0, drag.clientY - rect.top) / pixelsPerHour + Math.max(0, CALENDAR_START_HOUR - item.start);
  };
  if (item.kind === "event") {
    const event = item.event as EventOccurrence;
    return (
      <div
        role="button"
        tabIndex={tabIndex}
        aria-label={markedLabel(calendarItemLabel({ kind: "event", event }), eventMark(event.series_id))}
        data-item-id={calendarItemId({ kind: "event", event })}
        className={`planner-timed-item event${height >= (designSystem ? 40 : MIN_MULTILINE_TITLE_HEIGHT) ? " multiline-title" : ""}`}
        title={event.title}
        draggable={!resize && !item.continued}
        style={style}
        onPointerDownCapture={notePress}
        onDragStart={(drag) => {
          if (resizeStart.current || pressedOnHandle.current || item.continued) {
            drag.preventDefault();
            return;
          }
          drag.dataTransfer.setData(
            EVENT_DRAG,
            JSON.stringify({ seriesId: event.series_id, occurrenceKey: event.occurrence_key }),
          );
          drag.dataTransfer.effectAllowed = "move";
          onDragPreviewStart({
            label: event.title,
            color: event.color ?? "var(--accent)",
            durationHours: Math.max(0.25, item.end - item.start),
            grabOffsetHours: grabOffsetHours(drag),
          });
        }}
        onContextMenu={(menu) => {
          menu.preventDefault();
          onEventMenu(menu, event);
        }}
        onClick={() => onEvent(event.series_id, event.occurrence_key)}
        onKeyDown={(key) => {
          if (sharedKeys(key, { kind: "event", event })) return;
          if (key.target === key.currentTarget && (key.key === "Enter" || key.key === " ")) {
            key.preventDefault();
            onEvent(event.series_id, event.occurrence_key);
          }
        }}
      >
        <CalendarEventTitle>{event.title}</CalendarEventTitle>
        <UnsentMark mark={eventMark(event.series_id)} />
        {handle}
      </div>
    );
  }
  if (item.kind === "overlay") {
    const overlay = item.overlay as CalendarOverlayOccurrence;
    return (
      <button
        type="button"
        className={`planner-timed-item overlay${height >= (designSystem ? 40 : MIN_MULTILINE_TITLE_HEIGHT) ? " multiline-title" : ""}`}
        title={tc("a subscribed event and its calendar", "{title} · {source}", {
          title: overlay.title,
          source: overlay.source_name,
        })}
        style={style}
        tabIndex={tabIndex}
        aria-label={calendarItemLabel({ kind: "overlay", overlay })}
        data-item-id={calendarItemId({ kind: "overlay", overlay })}
        onKeyDown={(key) => void sharedKeys(key, { kind: "overlay", overlay })}
        onClick={() => onOverlay(overlay)}
      >
        <CalendarEventTitle>{overlay.title}</CalendarEventTitle>
        <SubscribedMark />
      </button>
    );
  }
  const session = item.session as CalendarWorkSession;
  return (
    <div
      className={`planner-timed-item session status-${session.task_status}`}
      role="button"
      tabIndex={tabIndex}
      aria-label={calendarItemLabel({ kind: "session", session })}
      data-item-id={calendarItemId({ kind: "session", session })}
      draggable={!resize && !item.continued}
      onPointerDownCapture={notePress}
      onDragStart={(event) => {
        if (resizeStart.current || pressedOnHandle.current || item.continued) {
          event.preventDefault();
          return;
        }
        event.dataTransfer.setData(SESSION_DRAG, session.session.id);
        event.dataTransfer.effectAllowed = "move";
        onDragPreviewStart({
          label: `◷ ${session.task_title}`,
          color: session.color ?? "var(--accent)",
          durationHours: Math.max(0.25, item.end - item.start),
          grabOffsetHours: grabOffsetHours(event),
        });
      }}
      onContextMenu={(event) => {
        event.preventDefault();
        onSessionMenu(event, session.session);
      }}
      onClick={() => onSession(session.session)}
      onKeyDown={(event) => {
        if (sharedKeys(event, { kind: "session", session })) return;
        if (event.target === event.currentTarget && (event.key === "Enter" || event.key === " ")) {
          event.preventDefault();
          onSession(session.session);
        }
      }}
      style={style}
    >
      <strong>◷ {session.task_title}</strong>
      <span>{t(SESSION_LINE[session.task_status], { count: Math.round((item.end - item.start) * 60) })}</span>
      {handle}
    </div>
  );
}
