import {
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type MouseEvent,
  useRef,
} from "react";
import { EventMarks, markedLabel, UnsentMark } from "./eventMarks";
import { dismissOnEscape, useDismissLayer } from "../../design-system/dismiss";
import type {
  CalendarOverlayOccurrence,
  CalendarWorkSession,
  EventOccurrence,
  PlannerCalendarRange,
  PlannerWorkSession,
} from "../../ipc/types";
import { EVENT_DRAG, SESSION_DRAG, isoDay } from "./calendarModel";
import { SubscribedMark } from "./SubscribedMark";
import { BOARD_TASK_DRAG, boardTaskDrag, isTaskDrag } from "./taskDrag";
import { TASK_DRAG } from "./UnscheduledTray";
import { toZoned, viewerZone } from "./zonedTime";
import {
  calendarItemId,
  calendarItemLabel,
  calendarItemTitle,
  useCalendarItemKeys,
  type CalendarItem,
  type CalendarWrite,
} from "./calendarItemKeys";
import { monthKeyTarget, nearestWeekday, spokenDate } from "./calendarKeys";
import { announce, usePlannerAnnouncer } from "./plannerAnnouncer";
import "./calendarKeyboard.css";
import { t, tn } from "../../i18n";
import { date as formatDate } from "../../i18n/format";

type MonthEntry =
  | { kind: "event"; key: string; label: string; color: string; event: EventOccurrence }
  | { kind: "overlay"; key: string; label: string; color: string; overlay: CalendarOverlayOccurrence }
  | { kind: "session"; key: string; label: string; color: string; session: CalendarWorkSession };
type ContextTarget = ({ kind: "event"; event: EventOccurrence } | { kind: "session"; session: PlannerWorkSession }) & {
  x: number;
  y: number;
  /** Opened with Delete or Backspace: the item the focus returns to, what it was called and its day. */
  keyboard?: { item: HTMLElement; title: string; day: string };
};
type ContextItem = { kind: "event"; event: EventOccurrence } | { kind: "session"; session: PlannerWorkSession };
/**
 * `label` is the dragged item's own title (the person's text), or null for a task dragged without
 * one, shown as "Work session". `task` marks a task being copied in, shown with "◷".
 */
type DragPreview = { day: string; targetDay: string; label: string | null; task?: true; color: string } | null;

export function MonthView({
  days,
  anchor,
  data,
  overlays,
  today,
  show,
  onDay,
  onCreate,
  onNavigate,
  onEvent,
  onSession,
  onOverlay,
  onEventMove,
  onSessionMove,
  onEventDelete,
  onSessionDelete,
  onTaskDrop,
}: {
  days: Date[];
  anchor: Date;
  data: PlannerCalendarRange;
  overlays: CalendarOverlayOccurrence[];
  today: string;
  show: { events: boolean; sessions: boolean; due: boolean };
  onDay(day: string): void;
  /** A new event on `day`, from the keyboard. */
  onCreate?(day: string): void;
  /** Shows the month around `day`: the arrow keys and a keyboard move can leave the days on screen. */
  onNavigate?(day: string): void;
  onEvent(id: string, key: string): void;
  onSession(session: PlannerWorkSession): void;
  onOverlay(item: CalendarOverlayOccurrence): void;
  onEventMove(event: EventOccurrence, day: string): CalendarWrite;
  onSessionMove(session: PlannerWorkSession, day: string): CalendarWrite;
  onEventDelete(event: EventOccurrence): CalendarWrite;
  onSessionDelete(session: PlannerWorkSession): CalendarWrite;
  /** A Board card dropped on a day: an all-day work session there. */
  onTaskDrop?(taskId: string, day: string): void;
}) {
  const eventMark = useContext(EventMarks);
  const [dragPreview, setDragPreview] = useState<DragPreview>(null),
    [contextTarget, setContextTarget] = useState<ContextTarget | null>(null),
    cellId = useId();
  const contextMenu = useRef<HTMLDivElement>(null),
    gridRef = useRef<HTMLDivElement>(null);
  // The grid is one stop for Tab: this day is it, and the arrow keys move it.
  const [focusedDay, setFocusedDay] = useState("");
  usePlannerAnnouncer();
  // A task dragged in from another pane ends there: its preview goes with it.
  useEffect(() => {
    const clear = () => setDragPreview((current) => (current?.day === "" ? null : current));
    window.addEventListener("dragend", clear);
    window.addEventListener("drop", clear);
    return () => {
      window.removeEventListener("dragend", clear);
      window.removeEventListener("drop", clear);
    };
  }, []);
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
  // Timed items sit on every day they touch on the viewer's clock, as in Week view.
  const zone = viewerZone();
  // A timed item shown on a later day of its run moves from its first day only: dropping that
  // copy elsewhere would shift the item by the days between.
  const startsHere = (item: { all_day: boolean; start_value: string }, day: string) =>
    item.all_day || toZoned(item.start_value, zone).day === day;
  const weekdays = days.slice(0, 5).map((day) => formatDate(day, { weekday: "short" }));
  // Each timed item's first and last day on the viewer's clock are worked out once per data change
  // (a new cache when the items change), not once per cell. Like `touchesDay`: the end is exclusive,
  // and a zero-length item belongs to its own day.
  const daySpans = useMemo(() => new Map<object, [string, string]>(), [data, overlays, zone]);
  const fallsOn = (item: { all_day: boolean; start_value: string; end_value: string }, day: string) => {
    if (item.all_day) return item.start_value <= day && item.end_value > day;
    let span = daySpans.get(item);
    if (span === undefined) {
      const start = Date.parse(item.start_value),
        end = Math.max(start, Date.parse(item.end_value));
      // An unreadable time falls on no day, as with `touchesDay`.
      span = Number.isNaN(start)
        ? ["", ""]
        : [toZoned(start, zone).day, toZoned(end > start ? end - 1 : start, zone).day];
      daySpans.set(item, span);
    }
    return span[0] <= day && day <= span[1];
  };
  const openMenu = (event: MouseEvent, target: ContextItem) => {
    event.preventDefault();
    event.stopPropagation();
    setContextTarget({ ...target, x: event.clientX, y: event.clientY });
  };
  const dayIds = useMemo(() => days.map(isoDay), [days]),
    // The focused day, or today, or the first day of the month shown when the view moved away from it.
    activeDay = dayIds.includes(focusedDay)
      ? focusedDay
      : dayIds.includes(today)
        ? today
        : (dayIds.find((day) => new Date(`${day}T12:00:00`).getMonth() === anchor.getMonth()) ?? dayIds[0] ?? "");
  const cellElement = (day: string) => gridRef.current?.querySelector<HTMLElement>(`[data-cell="${day}"]`) ?? null;
  /** Set when the focused day is about to be drawn, perhaps in another month. */
  const cellFocus = useRef(false);
  useLayoutEffect(() => {
    if (!cellFocus.current) return;
    const element = cellElement(activeDay);
    if (!element) return;
    element.focus();
    cellFocus.current = false;
  });
  /** Moves the grid's focus to a day; the view follows when it isn't on screen, or when asked to. */
  const focusDay = (day: string, follow = false) => {
    setFocusedDay(day);
    cellFocus.current = true;
    // A day that isn't on screen takes the focus once the view has followed.
    if (follow || !dayIds.includes(day)) return onNavigate?.(day);
    cellElement(day)?.focus();
    cellFocus.current = false;
  };
  const onCellKey = (event: KeyboardEvent<HTMLElement>, day: string) => {
    if (event.target !== event.currentTarget || event.altKey || event.metaKey || event.ctrlKey) return;
    const key = event.key.length === 1 ? event.key.toLowerCase() : event.key;
    if (key === "Enter" || key === " ") {
      event.preventDefault();
      return onDay(day);
    }
    if (key === "n" && onCreate) {
      event.preventDefault();
      return onCreate(day);
    }
    if (key === "t") {
      event.preventDefault();
      return focusDay(nearestWeekday(isoDay(new Date())), true);
    }
    const target = monthKeyTarget(day, event);
    if (!target) return;
    event.preventDefault();
    // Page Up and Page Down turn the page, even when the day they land on is already drawn.
    focusDay(target, key === "PageUp" || key === "PageDown");
  };
  const itemKeys = useCalendarItemKeys({
    root: gridRef,
    data,
    days: dayIds,
    weekdaysOnly: true,
    vertical: "week",
    onEventMove: (event, day) => onEventMove(event, day),
    onSessionMove: (session, day) => onSessionMove(session, day),
    onNavigate,
    onDelete: (item, element) => {
      if (item.kind === "overlay") return;
      const box = element.getBoundingClientRect(),
        at = {
          x: box.left,
          y: box.bottom,
          keyboard: { item: element, title: calendarItemTitle(item), day: activeDay },
        };
      setContextTarget(
        item.kind === "event"
          ? { kind: "event", event: item.event, ...at }
          : { kind: "session", session: item.session.session, ...at },
      );
    },
    fallback: () => cellElement(activeDay),
  });
  /** The keys every calendar item shares; Escape goes back to the item's day. True when the key was used. */
  const onItemKey = (event: KeyboardEvent<HTMLElement>, item: CalendarItem, day: string) =>
    itemKeys.onKeyDown(event, item, { escape: () => focusDay(day) });
  const confirmDelete = (target: ContextTarget) => {
    setContextTarget(null);
    const written = target.kind === "event" ? onEventDelete(target.event) : onSessionDelete(target.session),
      from = target.keyboard;
    if (!from) return;
    // The item is about to go: the focus waits on its day.
    focusDay(from.day);
    void Promise.resolve(written).then((ok) => {
      if (ok !== false)
        announce(
          target.kind === "event" && target.event.recurring
            ? t("{title} deleted. Only this occurrence was deleted.", { title: from.title })
            : t("{title} deleted.", { title: from.title }),
        );
    });
  };
  const weeks = Array.from({ length: Math.ceil(days.length / 5) }, (_, index) => days.slice(index * 5, index * 5 + 5));
  return (
    <>
      <div
        className="planner-month"
        role="grid"
        ref={gridRef}
        aria-label={t("Calendar, {month}", {
          month: formatDate(anchor, { month: "long", year: "numeric" }),
        })}
      >
        {/** biome-ignore lint/a11y/useFocusableInteractive: a11y baseline */}
        <div className="planner-month-row" role="row">
          {weekdays.map((weekday, index) => (
            // biome-ignore lint/a11y/useFocusableInteractive: a11y baseline
            <div
              className="planner-month-weekday"
              role="columnheader"
              aria-label={days[index] && formatDate(days[index], { weekday: "long" })}
              key={`${weekday}:${index}`}
            >
              {weekday}
            </div>
          ))}
        </div>
        {weeks.map((week) => (
          // biome-ignore lint/a11y/useFocusableInteractive: a11y baseline
          <div className="planner-month-row" role="row" key={isoDay(week[0])}>
            {week.map((date) => {
              const day = isoDay(date),
                events = show.events ? data.events.filter((item) => fallsOn(item, day)) : [],
                external = overlays.filter((item) => fallsOn(item, day)),
                sessions = show.sessions ? data.work_sessions.filter((item) => fallsOn(item.session, day)) : [],
                due = show.due ? data.due_markers.filter((item) => item.date === day) : [],
                work = data.workload.find((item) => item.date === day)?.minutes ?? 0;
              const entries: MonthEntry[] = [
                ...events.map((event) => ({
                  kind: "event" as const,
                  key: `event:${event.series_id}:${event.occurrence_key}`,
                  label: event.title,
                  color: event.color ?? "var(--accent)",
                  event,
                })),
                ...external.map((overlay) => ({
                  kind: "overlay" as const,
                  key: `overlay:${overlay.source_id}:${overlay.uid}:${overlay.occurrence_key}`,
                  label: overlay.title,
                  color: overlay.color ?? "var(--muted)",
                  overlay,
                })),
                ...sessions.map((session) => ({
                  kind: "session" as const,
                  key: `session:${session.session.id}`,
                  label: `◷ ${session.task_title}`,
                  color: session.color ?? "var(--accent)",
                  session,
                })),
              ];
              const shown = entries.length + due.length,
                tabIndex = day === activeDay ? 0 : -1;
              return (
                <div
                  role="gridcell"
                  tabIndex={tabIndex}
                  aria-label={spokenDate(day)}
                  aria-selected={day === activeDay}
                  aria-current={day === today ? "date" : undefined}
                  aria-describedby={shown ? `${cellId}-${day}` : undefined}
                  data-cell={day}
                  className={`planner-month-cell ${date.getMonth() !== anchor.getMonth() ? "other-month" : ""} ${day === today ? "today" : ""} ${dragPreview?.targetDay === day ? "drop-target" : ""}`}
                  key={day}
                  onClick={() => onDay(day)}
                  onKeyDown={(event) => onCellKey(event, day)}
                  onFocusCapture={() => setFocusedDay(day)}
                  onDragOver={(event) => {
                    event.preventDefault();
                    const types = event.dataTransfer.types;
                    if (isTaskDrag(types, TASK_DRAG)) {
                      event.dataTransfer.dropEffect = "copy";
                      const task = boardTaskDrag(types);
                      setDragPreview({
                        day: "",
                        targetDay: day,
                        label: task?.label ?? null,
                        task: true,
                        color: task?.color ?? "var(--accent)",
                      });
                      return;
                    }
                    setDragPreview((current) => (current ? { ...current, targetDay: day } : current));
                  }}
                  onDrop={(event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    setDragPreview(null);
                    const eventKey = event.dataTransfer.getData(EVENT_DRAG),
                      sessionId = event.dataTransfer.getData(SESSION_DRAG),
                      taskId = event.dataTransfer.getData(BOARD_TASK_DRAG) || event.dataTransfer.getData(TASK_DRAG);
                    if (taskId) onTaskDrop?.(taskId, day);
                    else if (eventKey) {
                      try {
                        const key = JSON.parse(eventKey) as { seriesId: string; occurrenceKey: string };
                        const occurrence = data.events.find(
                          (item) => item.series_id === key.seriesId && item.occurrence_key === key.occurrenceKey,
                        );
                        if (occurrence) onEventMove(occurrence, day);
                      } catch {
                        /* Ignore invalid external drag data. */
                      }
                    } else if (sessionId) {
                      const session = data.work_sessions.find((item) => item.session.id === sessionId)?.session;
                      if (session) onSessionMove(session, day);
                    }
                  }}
                >
                  <span className="planner-month-date">{date.getDate()}</span>
                  {shown > 0 && (
                    <span className="planner-sr-only" id={`${cellId}-${day}`}>
                      {tn(shown, "{count} item", "{count} items")}
                    </span>
                  )}
                  {work > 0 && (
                    <span className="planner-workload" title={t("{work} planned minutes", { work })}>
                      {t("{hours}h", { hours: Math.round((work / 60) * 10) / 10 })}
                    </span>
                  )}
                  {due.map((marker) => (
                    <span
                      className="planner-due"
                      key={marker.task_id}
                      style={{ borderColor: marker.color ?? "var(--danger)" }}
                    >
                      ◆ <span data-user-content>{marker.title}</span>
                    </span>
                  ))}
                  {dragPreview?.targetDay === day && dragPreview.day !== day && (
                    <span
                      className="planner-month-drop-preview"
                      style={{ "--preview-color": dragPreview.color } as CSSProperties}
                    >
                      ↳ {dragPreview.task && "◷ "}
                      {dragPreview.label === null ? (
                        t("Work session")
                      ) : (
                        <span data-user-content>{dragPreview.label}</span>
                      )}
                    </span>
                  )}
                  {entries.slice(0, 3).map((entry) =>
                    entry.kind === "event" ? (
                      <button
                        type="button"
                        className="planner-month-item event-card"
                        draggable={startsHere(entry.event, day)}
                        style={{ borderColor: entry.color }}
                        key={entry.key}
                        tabIndex={tabIndex}
                        aria-label={markedLabel(calendarItemLabel(entry), eventMark(entry.event.series_id))}
                        data-item-id={calendarItemId(entry)}
                        onKeyDown={(event) => void onItemKey(event, entry, day)}
                        onDragStart={(drag) => {
                          drag.stopPropagation();
                          drag.dataTransfer.setData(
                            EVENT_DRAG,
                            JSON.stringify({
                              seriesId: entry.event.series_id,
                              occurrenceKey: entry.event.occurrence_key,
                            }),
                          );
                          drag.dataTransfer.effectAllowed = "move";
                          setDragPreview({ day, targetDay: day, label: entry.label, color: entry.color });
                        }}
                        onDragEnd={() => setDragPreview(null)}
                        onContextMenu={(event) => openMenu(event, { kind: "event", event: entry.event })}
                        onClick={(click) => {
                          click.stopPropagation();
                          onEvent(entry.event.series_id, entry.event.occurrence_key);
                        }}
                      >
                        <span data-user-content>{entry.label}</span>
                        <UnsentMark mark={eventMark(entry.event.series_id)} />
                      </button>
                    ) : entry.kind === "overlay" ? (
                      <button
                        type="button"
                        className="planner-month-item read-only event-card"
                        title={`${entry.label} · ${entry.overlay.source_name}`}
                        // The tooltip is the feed's own text: the event's title and the feed's name.
                        data-user-label
                        style={{ borderColor: entry.color }}
                        key={entry.key}
                        tabIndex={tabIndex}
                        aria-label={calendarItemLabel(entry)}
                        data-item-id={calendarItemId(entry)}
                        onKeyDown={(event) => void onItemKey(event, entry, day)}
                        onClick={(click) => {
                          click.stopPropagation();
                          onOverlay(entry.overlay);
                        }}
                      >
                        <span data-user-content>{entry.label}</span>
                        <SubscribedMark />
                      </button>
                    ) : (
                      <span
                        className="planner-month-item"
                        role="button"
                        tabIndex={tabIndex}
                        aria-label={calendarItemLabel(entry)}
                        data-item-id={calendarItemId(entry)}
                        draggable={startsHere(entry.session.session, day)}
                        style={{ borderColor: entry.color }}
                        key={entry.key}
                        onDragStart={(drag) => {
                          drag.stopPropagation();
                          drag.dataTransfer.setData(SESSION_DRAG, entry.session.session.id);
                          drag.dataTransfer.effectAllowed = "move";
                          setDragPreview({ day, targetDay: day, label: entry.label, color: entry.color });
                        }}
                        onDragEnd={() => setDragPreview(null)}
                        onContextMenu={(event) => openMenu(event, { kind: "session", session: entry.session.session })}
                        onClick={(click) => {
                          click.stopPropagation();
                          onSession(entry.session.session);
                        }}
                        onKeyDown={(event) => {
                          if (onItemKey(event, entry, day)) return;
                          if (event.key === "Enter" || event.key === " ") {
                            event.preventDefault();
                            event.stopPropagation();
                            onSession(entry.session.session);
                          }
                        }}
                      >
                        <span data-user-content>{entry.label}</span>
                      </span>
                    ),
                  )}
                  {entries.length > 3 && (
                    <span className="calendar-more">{tn(entries.length - 3, "+{count} more", "+{count} more")}</span>
                  )}
                </div>
              );
            })}
          </div>
        ))}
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
