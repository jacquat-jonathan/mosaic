import { useRef, type KeyboardEvent, type RefObject } from "react";
import type {
  CalendarOverlayOccurrence,
  CalendarWorkSession,
  EventOccurrence,
  PlannerCalendarRange,
  PlannerWorkSession,
} from "../../ipc/types";
import { CALENDAR_END_HOUR, CALENDAR_START_HOUR } from "./calendarModel";
import { movedHour, shiftDay, spokenDay, spokenSlot, spokenTime, spokenWhen } from "./calendarKeys";
import { announce } from "./plannerAnnouncer";
import { useKeptFocus, useSerialQueue } from "./plannerFocus";
import { toZoned, viewerZone } from "./zonedTime";
import { t, tc } from "../../i18n";

/** Something the calendar draws that can take the focus. */
export type CalendarItem =
  | { kind: "event"; event: EventOccurrence }
  | { kind: "session"; session: CalendarWorkSession }
  | { kind: "overlay"; overlay: CalendarOverlayOccurrence };

/** What a move or a delete came to: `false` when it failed or changed nothing. */
export type CalendarWrite = boolean | undefined | Promise<boolean | undefined>;

/**
 * What an item is found by after a move, on its `data-item-id`. A single event's occurrence key is
 * its day, which a move changes, so only an occurrence of a repeating event is told apart by it.
 */
export const calendarItemId = (item: CalendarItem) =>
  item.kind === "event"
    ? item.event.recurring
      ? `event:${item.event.series_id}:${item.event.occurrence_key}`
      : `event:${item.event.series_id}`
    : item.kind === "session"
      ? `session:${item.session.session.id}`
      : `overlay:${item.overlay.source_id}:${item.overlay.uid}:${item.overlay.occurrence_key}`;

export const calendarItemTitle = (item: CalendarItem) =>
  item.kind === "event" ? item.event.title : item.kind === "session" ? item.session.task_title : item.overlay.title;

const times = (item: CalendarItem) =>
  item.kind === "event" ? item.event : item.kind === "session" ? item.session.session : item.overlay;

/** An item's accessible name: what it is and when, and that a subscribed event can't be changed. */
export const calendarItemLabel = (item: CalendarItem) =>
  item.kind === "event"
    ? tc("an event's accessible name", "{title}, {when}", { title: item.event.title, when: spokenWhen(item.event) })
    : item.kind === "session"
      ? t("Work session: {title}, {when}", {
          title: item.session.task_title,
          when: spokenWhen(item.session.session),
        })
      : t("{title}, {when}, read-only, from {source}", {
          title: item.overlay.title,
          when: spokenWhen(item.overlay),
          source: item.overlay.source_name,
        });

/** The item as it is loaded now: a queued move starts from where the move before it ended. */
function loaded(data: PlannerCalendarRange, item: CalendarItem): CalendarItem | null {
  if (item.kind === "event") {
    const id = calendarItemId(item),
      event = data.events.find((other) => calendarItemId({ kind: "event", event: other }) === id);
    return event ? { kind: "event", event } : null;
  }
  if (item.kind === "session") {
    const session = data.work_sessions.find((other) => other.session.id === item.session.session.id);
    return session ? { kind: "session", session } : null;
  }
  return item;
}

/** The first element drawn for an item: an item that runs over several days is drawn on each. */
export function calendarItemElement(root: HTMLElement | null, id: string): HTMLElement | null {
  for (const element of root?.querySelectorAll<HTMLElement>("[data-item-id]") ?? [])
    if (element.dataset.itemId === id) return element;
  return null;
}

/**
 * The keys of a focused calendar item, in every view:
 * - Alt+Left / Alt+Right move it by a day, Alt+Up / Alt+Down by one step (15 minutes in the time
 *   grid, a week in Month view);
 * - Shift+Alt+Up / Shift+Alt+Down change when it ends, where the view can resize;
 * - Delete and Backspace ask before deleting it;
 * - Escape goes back to the grid.
 *
 * A move calls `onEventMove` / `onSessionMove`, the callbacks a pointer drop calls, so both behave
 * the same; then the view follows the item, the focus stays on it and the move is announced.
 */
export function useCalendarItemKeys(options: {
  /** The grid's element: items are looked up in it. */
  root: RefObject<HTMLElement | null>;
  data: PlannerCalendarRange;
  /** The days on screen, as `YYYY-MM-DD`. */
  days: readonly string[];
  /** Week and Month view show Monday to Friday. */
  weekdaysOnly: boolean;
  /** What Alt+Up and Alt+Down move by: 15 minutes in the time grid, a week in Month view. */
  vertical: "time" | "week";
  onEventMove(event: EventOccurrence, day: string, hour: number | null): CalendarWrite;
  onSessionMove(session: PlannerWorkSession, day: string, hour: number | null): CalendarWrite;
  /** Shows the days around `day`. */
  onNavigate?(day: string): void;
  /** Opens the Delete menu next to `element`. */
  onDelete(item: CalendarItem, element: HTMLElement): void;
  /** Where the focus stands while a moved item isn't drawn. */
  fallback(): HTMLElement | null;
}) {
  const latest = useRef(options);
  latest.current = options;
  const focus = useKeptFocus(
      options.root,
      (id) => calendarItemElement(latest.current.root.current, id),
      () => latest.current.fallback(),
    ),
    enqueue = useSerialQueue();

  const move = (item: CalendarItem, byDays: number, bySteps: number) => {
    const title = calendarItemTitle(item);
    if (item.kind === "overlay")
      return announce(
        t("Can't move {title}: {source_name} is a read-only calendar.", {
          title,
          source_name: item.overlay.source_name,
        }),
      );
    const id = calendarItemId(item);
    focus.keep(id);
    enqueue(async () => {
      focus.keep(id);
      try {
        const now = latest.current,
          fresh = loaded(now.data, item);
        if (!fresh || fresh.kind === "overlay") return;
        const when = times(fresh),
          zone = viewerZone(),
          start = when.all_day ? null : toZoned(when.start_value, zone),
          startDay = start?.day ?? when.start_value;
        let day = startDay,
          hour: number | null = null,
          said: string;
        if (now.vertical === "week") day = shiftDay(day, byDays + bySteps * 5, true);
        else if (byDays) day = shiftDay(day, byDays, now.weekdaysOnly);
        if (!start) {
          if (bySteps && now.vertical === "time")
            return announce(
              t("{title} lasts all day. Move it by day with Alt and the left or right arrow.", { title }),
            );
          said = spokenWhen({ ...when, start_value: day, end_value: shiftDay(day, daysBetween(when), false) });
        } else {
          const length = Math.max(0.25, (Date.parse(when.end_value) - Date.parse(when.start_value)) / 3600000);
          hour = start.hour;
          if (bySteps && now.vertical === "time") {
            const target = movedHour(start.hour, start.hour + length, bySteps);
            if (target === null)
              return announce(
                bySteps < 0
                  ? t("Can't move {title} earlier: the calendar shows {start} to {end}.", {
                      title,
                      start: spokenTime(CALENDAR_START_HOUR),
                      end: spokenTime(CALENDAR_END_HOUR),
                    })
                  : t("Can't move {title} later: the calendar shows {start} to {end}.", {
                      title,
                      start: spokenTime(CALENDAR_START_HOUR),
                      end: spokenTime(CALENDAR_END_HOUR),
                    }),
              );
            hour = target;
          }
          said =
            hour + length <= 24
              ? spokenSlot(day, hour, hour + length)
              : t("{day}, {time}, for {hours} hours", {
                  day: spokenDay(day),
                  time: spokenTime(hour),
                  hours: Math.round(length * 10) / 10,
                });
        }
        const written = await (fresh.kind === "event"
          ? now.onEventMove(fresh.event, day, hour)
          : now.onSessionMove(fresh.session.session, day, hour));
        // A failed move shows its reason in the calendar's own alert.
        if (written === false) return;
        if (!now.days.includes(day)) now.onNavigate?.(day);
        announce(
          fresh.kind === "event" && fresh.event.recurring
            ? t("{title} moved to {said}. Only this occurrence moved.", { title, said })
            : t("{title} moved to {said}.", { title, said }),
        );
      } finally {
        focus.settle();
      }
    });
  };

  /**
   * Handles a key pressed on an item. `resizeEnd` changes its end by minutes and returns the new
   * end as hours since midnight, or `null` when it can't; views that can't resize leave it out.
   * True when the key was used.
   */
  const onKeyDown = (
    event: KeyboardEvent<HTMLElement>,
    item: CalendarItem,
    context: { escape(): void; resizeEnd?(minutes: number): number | null },
  ): boolean => {
    if (event.target !== event.currentTarget || event.metaKey || event.ctrlKey) return false;
    const { key } = event,
      title = calendarItemTitle(item),
      arrow = key === "ArrowLeft" || key === "ArrowRight" || key === "ArrowUp" || key === "ArrowDown";
    const used = () => {
      event.preventDefault();
      event.stopPropagation();
      return true;
    };
    if (event.altKey && event.shiftKey && (key === "ArrowUp" || key === "ArrowDown")) {
      if (item.kind === "overlay")
        announce(
          t("Can't resize {title}: {source_name} is a read-only calendar.", {
            title,
            source_name: item.overlay.source_name,
          }),
        );
      else if (!context.resizeEnd) announce(t("Open {title} to change how long it lasts.", { title }));
      else {
        const end = context.resizeEnd(key === "ArrowUp" ? -15 : 15);
        announce(
          end === null
            ? key === "ArrowUp"
              ? t("Can't make {title} shorter than 15 minutes.", { title })
              : t("Can't make {title} end any later here.", { title })
            : t("{title} now ends at {spokenTime}.", { title, spokenTime: spokenTime(end) }),
        );
      }
      return used();
    }
    if (event.altKey && !event.shiftKey && arrow) {
      if (key === "ArrowLeft" || key === "ArrowRight") move(item, key === "ArrowLeft" ? -1 : 1, 0);
      else move(item, 0, key === "ArrowUp" ? -1 : 1);
      return used();
    }
    if (event.altKey || event.shiftKey) return false;
    if (key === "Delete" || key === "Backspace") {
      if (item.kind === "overlay")
        announce(
          t("Can't delete {title}: {source_name} is a read-only calendar.", {
            title,
            source_name: item.overlay.source_name,
          }),
        );
      else latest.current.onDelete(item, event.currentTarget);
      return used();
    }
    if (key === "Escape") {
      context.escape();
      return used();
    }
    return false;
  };
  return { onKeyDown };
}

/** How many days after its first an all-day item ends (its end is exclusive). */
const daysBetween = (when: { start_value: string; end_value: string }) =>
  Math.max(
    1,
    Math.round((Date.parse(`${when.end_value}T00:00:00Z`) - Date.parse(`${when.start_value}T00:00:00Z`)) / 86400000),
  );
