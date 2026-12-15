import {
  useEffect,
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
} from "../../ipc/types";
import {
  CALENDAR_END_HOUR,
  CALENDAR_MINUTES_PER_STEP,
  CALENDAR_START_HOUR,
  EVENT_DRAG,
  SESSION_DRAG,
  isoDay,
  timedLayout,
  visibleCalendarHours,
  type ResizeEdge,
} from "./calendarModel";
import { SubscribedMark } from "./SubscribedMark";
import { TASK_DRAG, type TaskDragPreview } from "./UnscheduledTray";
import { BOARD_TASK_DRAG, boardTaskDrag, isTaskDrag } from "./taskDrag";
import { CalendarEventTitle } from "./CalendarEventTitle";

const MIN_HOUR_HEIGHT = 40;
const MIN_MULTILINE_TITLE_HEIGHT = 34;
const HOURS = visibleCalendarHours();
const hourLabel = (hour: number) => {
  const whole = Math.floor(hour),
    minutes = Math.round((hour - whole) * 60);
  return new Date(2020, 0, 1, whole, minutes).toLocaleTimeString(undefined, {
    hour: "numeric",
    minute: minutes ? "2-digit" : undefined,
  });
};
type SelectedRange = { day: string; startHour: number; endHour: number };
type ContextTarget =
  | { kind: "event"; event: EventOccurrence; x: number; y: number }
  | { kind: "session"; session: PlannerWorkSession; x: number; y: number };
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
  onEvent(id: string, key: string): void;
  onSession(session: PlannerWorkSession): void;
  onOverlay(item: CalendarOverlayOccurrence): void;
  onEmptyRange(day: string, startHour: number, endHour: number): void;
  onTaskDrop(taskId: string, day: string, hour: number | null): void;
  onSessionMove(session: PlannerWorkSession, day: string, hour: number | null): void;
  onEventMove(event: EventOccurrence, day: string, hour: number | null): void;
  onEventResize(event: EventOccurrence, minutes: number, edge?: ResizeEdge): void;
  onSessionResize(session: PlannerWorkSession, minutes: number, edge?: ResizeEdge): void;
  onEventDelete(event: EventOccurrence): void;
  onSessionCancel(session: PlannerWorkSession): void;
}) {
  const [selecting, setSelecting] = useState<{ day: string; startHour: number; currentHour: number } | null>(null),
    [displayRange, setDisplayRange] = useState(selectedRange),
    [now, setNow] = useState(() => new Date()),
    [hourHeight, setHourHeight] = useState(MIN_HOUR_HEIGHT),
    [contextTarget, setContextTarget] = useState<ContextTarget | null>(null),
    [dropPreview, setDropPreview] = useState<DropPreview | null>(null);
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
    onDismiss: () => setContextTarget(null),
  });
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
        : (current ?? { label: "New work session", color: "var(--accent)", durationHours: 1 })),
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
    currentTime = now.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  const gridStyle = {
    "--planner-hour-height": `${hourHeight}px`,
    "--planner-grid-height": `${HOURS.length * hourHeight}px`,
  } as CSSProperties;
  return (
    <div className="planner-week-wrap" ref={wrapRef} style={gridStyle}>
      <div className="planner-week-head" ref={headRef}>
        <div />
        {days.map((date) => {
          const day = isoDay(date);
          return (
            <div className={day === currentDay ? "today" : ""} key={day}>
              <strong>{date.toLocaleDateString(undefined, { weekday: "short" })}</strong>
              <span>{date.getDate()}</span>
            </div>
          );
        })}
      </div>
      <div className="planner-all-day" ref={allDayRef}>
        <div className="planner-time-label">All day</div>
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
                </button>
              ))}
              {external.map((item) => (
                <button
                  type="button"
                  className="planner-event-chip read-only"
                  title={`${item.title} · ${item.source_name}`}
                  style={{ borderColor: item.color ?? "var(--muted)" }}
                  key={`${item.source_id}:${item.uid}:${item.occurrence_key}`}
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
      <div className="planner-time-scroll">
        {showNow && <div className="planner-now-line" aria-hidden="true" style={{ top: nowTop }} />}
        <div className="planner-hours">
          {showNow && (
            <time
              className="planner-now-label"
              dateTime={now.toISOString()}
              aria-label={`Current time ${currentTime}`}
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
                : displayRange?.day === day
                  ? { start: displayRange.startHour, end: displayRange.endHour }
                  : null;
          return (
            <div
              className="planner-time-day"
              key={day}
              onDragOver={(event) => previewDrop(event, day, hourAtPointer(event))}
              onDrop={(event) => drop(event, day, hourAtPointer(event))}
            >
              {HOURS.map((hour) => (
                <button
                  type="button"
                  className="planner-hour-cell"
                  onClick={(event) => {
                    if (event.detail === 0) onEmptyRange(day, hour, hour + 1);
                  }}
                  aria-label={`Create event ${day} ${hourLabel(hour)}`}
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
                        aria-label={`${offHoursTitle(item)} at ${hourLabel(item.start)}, outside the visible hours`}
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
      {contextTarget && (
        <div
          ref={contextMenu}
          className="planner-session-menu"
          role="menu"
          style={{ left: contextTarget.x, top: contextTarget.y }}
          onClick={(event) => event.stopPropagation()}
          onKeyDown={dismissOnEscape}
        >
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              if (contextTarget.kind === "event") onEventDelete(contextTarget.event);
              else onSessionCancel(contextTarget.session);
              setContextTarget(null);
            }}
          >
            Delete
          </button>
        </div>
      )}
    </div>
  );
}

function SessionChip({
  item,
  onDragStart,
  onMenu,
  onSelect,
}: {
  item: CalendarWorkSession;
  onDragStart(): void;
  onMenu(event: MouseEvent, session: PlannerWorkSession): void;
  onSelect(session: PlannerWorkSession): void;
}) {
  return (
    <span
      className={`planner-session-chip status-${item.task_status}`}
      role="button"
      tabIndex={0}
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
  const commitResize = (delta: number, edge: ResizeEdge) => {
    delta = clampDelta(delta, edge);
    if (delta && item.event) onEventResize(item.event, delta, edge);
    else if (delta && item.session) onSessionResize(item.session.session, delta, edge);
  };
  const pointerDelta = (y: number) => {
    const origin = resizeStart.current!;
    return clampDelta(Math.round((y - origin.y) / (origin.pixelsPerHour / 4)) * CALENDAR_MINUTES_PER_STEP, origin.edge);
  };
  const handle =
    item.kind !== "overlay"
      ? (["start", "end"] as const)
          // An edge cut at midnight is not the item's real start or end.
          .filter((edge) => (edge === "start" ? !item.continued : !item.continues))
          .map((edge) => (
            <span
              key={edge}
              className={`planner-resize-handle resize-${edge}`}
              role="button"
              tabIndex={0}
              draggable={false}
              aria-label={`Resize ${item.event?.title ?? item.session?.task_title ?? "calendar item"} ${edge} in 15 minute steps`}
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
                commitResize(event.key === "ArrowUp" ? -CALENDAR_MINUTES_PER_STEP : CALENDAR_MINUTES_PER_STEP, edge);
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
        tabIndex={0}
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
          if (key.target === key.currentTarget && (key.key === "Enter" || key.key === " ")) {
            key.preventDefault();
            onEvent(event.series_id, event.occurrence_key);
          }
        }}
      >
        <CalendarEventTitle>{event.title}</CalendarEventTitle>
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
        title={`${overlay.title} · ${overlay.source_name}`}
        style={style}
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
      tabIndex={0}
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
        if (event.target === event.currentTarget && (event.key === "Enter" || event.key === " ")) {
          event.preventDefault();
          onSession(session.session);
        }
      }}
      style={style}
    >
      <strong>◷ {session.task_title}</strong>
      <span>
        {Math.round((item.end - item.start) * 60)} min · {session.task_status.replace("-", " ")}
      </span>
      {handle}
    </div>
  );
}
