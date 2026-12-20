// The Board as a timeline: one bar per task on a date axis (see timelineModel.ts for where a bar starts
// and ends), arrows from each task to the tasks that wait on it, and the tasks with no dates listed apart.

import { AlertTriangle } from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { SegmentedControl, Select } from "../../design-system/components";
import { api } from "../../ipc/api";
import { errorMessage, type PlannerEpic, type PlannerTask, type PlannerTaskSpan } from "../../ipc/types";
import type { BoardFilters } from "../../state/boardViews";
import { vaultStorageKey } from "../../state/vaultStorage";
import { isoDay } from "./calendarModel";
import { statusTitle } from "./plannerModel";
import {
  DAY_WIDTH,
  daysBetween,
  lateText,
  shortDay,
  timelineBounds,
  timelineSections,
  timelineTicks,
  labelWidth,
  type TimelineGroup,
  type TimelineRow,
  type TimelineZoom,
} from "./timelineModel";
import "./timelineView.css";
import { t, tc } from "../../i18n";

const ROW = 34,
  SECTION = 30,
  LABEL = 240,
  /** Room for a vertical scrollbar, so filling the width never adds a horizontal one. */
  SCROLLBAR = 16;

interface Settings {
  zoom: TimelineZoom;
  group: TimelineGroup;
}
const DEFAULTS: Settings = { zoom: "week", group: "epic" };
const settingsKey = (root: string) => vaultStorageKey("board-timeline", root);
function loadSettings(root: string): Settings {
  try {
    const raw = JSON.parse(localStorage.getItem(settingsKey(root)) ?? "{}") as Partial<Settings>;
    return {
      zoom: raw.zoom === "day" || raw.zoom === "month" ? raw.zoom : DEFAULTS.zoom,
      group: raw.group === "status" ? "status" : DEFAULTS.group,
    };
  } catch {
    return DEFAULTS;
  }
}
function saveSettings(root: string, settings: Settings) {
  try {
    localStorage.setItem(settingsKey(root), JSON.stringify(settings));
  } catch {
    /* Kept for this session only. */
  }
}

/** Whether `task` (in the lane `epicId`) passes the Board's search and filters. */
export function matchesFilters(task: PlannerTask, epicId: string | null, filters: BoardFilters): boolean {
  const needle = filters.search.trim().toLowerCase();
  if (filters.epic && (filters.epic === "__unassigned" ? epicId !== null : epicId !== filters.epic)) return false;
  if (filters.status && task.status !== filters.status) return false;
  return !needle || `${task.title}\n${task.description}`.toLowerCase().includes(needle);
}

export function TimelineView({
  root,
  epics,
  tasks,
  filters,
  selectedId,
  onOpen,
}: {
  root: string;
  epics: PlannerEpic[];
  /** The tasks the Board loaded (for its lifecycle); a new list reloads the work-session spans. */
  tasks: PlannerTask[];
  filters: BoardFilters;
  selectedId: string | null;
  onOpen(id: string): void;
}) {
  const [settings, setSettings] = useState(() => loadSettings(root));
  const change = (patch: Partial<Settings>) => {
    const next = { ...settings, ...patch };
    setSettings(next);
    saveSettings(root, next);
  };
  const { zoom, group } = settings;
  const [spans, setSpans] = useState<PlannerTaskSpan[]>([]),
    [error, setError] = useState<string | null>(null);
  // One query for every task's planned work sessions, again with each Board load.
  useEffect(() => {
    let live = true;
    api.plannerTaskSpans().then(
      (next) => {
        if (!live) return;
        setSpans(next);
        setError(null);
      },
      (e) => live && setError(errorMessage(e)),
    );
    return () => {
      live = false;
    };
  }, [tasks]);
  const today = isoDay(new Date());
  const { sections, undated } = useMemo(
    () => timelineSections(epics, tasks, spans, group, today, (task, epicId) => matchesFilters(task, epicId, filters)),
    [epics, tasks, spans, group, today, filters],
  );
  const rows = sections.flatMap((section) => section.rows);
  const dayWidth = DAY_WIDTH[zoom];
  // The width on screen for the days, so the axis fills it.
  const region = useRef<HTMLElement>(null);
  const [available, setAvailable] = useState(0);
  useLayoutEffect(() => {
    const element = region.current;
    if (!element) return;
    const measure = () => setAvailable(element.clientWidth);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  // A title that doesn't fit in its bar is drawn just after it, and arrows leave from after the title.
  const barDays = (row: TimelineRow) => daysBetween(row.range.start, row.range.end) + 1;
  const outside = (row: TimelineRow) => labelWidth(row.task.title) > Math.max(1, barDays(row)) * dayWidth;
  const first = timelineBounds(rows, today, zoom);
  const lastLabel = Math.max(
    0,
    ...rows.map(
      (row) =>
        daysBetween(first.from, row.range.end) +
        1 +
        (outside(row) ? Math.ceil((labelWidth(row.task.title) + 16) / dayWidth) : 0),
    ),
  );
  const { from, to } = timelineBounds(
    rows,
    today,
    zoom,
    Math.max(Math.floor(Math.max(0, available - LABEL - 2 - SCROLLBAR) / dayWidth), lastLabel),
  );
  const width = (daysBetween(from, to) + 1) * dayWidth;
  const ticks = timelineTicks(from, to, zoom);
  const x = (day: string) => daysBetween(from, day) * dayWidth;

  // Where each row sits, for the arrows: below its section's header.
  const places = new Map<string, { row: TimelineRow; y: number }>();
  let y = 0;
  for (const section of sections) {
    y += SECTION;
    for (const row of section.rows) {
      places.set(row.task.id, { row, y: y + ROW / 2 });
      y += ROW;
    }
  }
  const bodyHeight = y;
  const arrows = rows.flatMap((row) =>
    (row.task.blocked_by ?? []).flatMap((blockerId) => {
      const from = places.get(blockerId);
      const toPlace = places.get(row.task.id);
      if (!from || !toPlace) return [];
      const x1 = x(from.row.range.end) + dayWidth + (outside(from.row) ? labelWidth(from.row.task.title) + 4 : 0),
        x2 = x(row.range.start),
        late = row.late.some((item) => item.task.id === blockerId);
      const bend = Math.max(16, Math.abs(x2 - x1) / 2);
      // Forwards: a curve. Backwards (the task starts before its blocker ends): out to the right, along
      // the line between the two rows, then into the bar from its left.
      const gap = toPlace.y > from.y ? toPlace.y - ROW / 2 : toPlace.y + ROW / 2;
      const d =
        x2 >= x1 + 16
          ? `M ${x1} ${from.y} C ${x1 + bend} ${from.y}, ${x2 - bend} ${toPlace.y}, ${x2 - 2} ${toPlace.y}`
          : `M ${x1} ${from.y} H ${x1 + 8} V ${gap} H ${x2 - 10} V ${toPlace.y} H ${x2 - 2}`;
      return [
        {
          key: `${blockerId}>${row.task.id}`,
          late,
          d,
        },
      ];
    }),
  );

  // Show today when the timeline opens or the zoom changes.
  const scroller = useRef<HTMLDivElement>(null);
  // (and when the first bars appear), not on every reload.
  const hasRows = rows.length > 0;
  // biome-ignore lint/correctness/useExhaustiveDependencies: scrolls on a zoom change only, not on every reload
  useLayoutEffect(() => {
    const box = scroller.current;
    if (box) box.scrollLeft = Math.max(0, x(today) - (box.clientWidth - LABEL) / 3);
  }, [zoom, hasRows]);

  const bars = useRef(new Map<string, HTMLButtonElement>());
  const order = [...rows.map((row) => row.task.id), ...undated.map((task) => task.id)];
  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>, id: string) => {
    const at = order.indexOf(id);
    const target =
      event.key === "ArrowDown"
        ? order[at + 1]
        : event.key === "ArrowUp"
          ? order[at - 1]
          : event.key === "Home"
            ? order[0]
            : event.key === "End"
              ? order[order.length - 1]
              : undefined;
    if (!target) return;
    event.preventDefault();
    const element = bars.current.get(target);
    element?.focus();
    element?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  };
  const keep = (id: string) => (element: HTMLButtonElement | null) => {
    if (element) bars.current.set(id, element);
    else bars.current.delete(id);
  };
  const epicColor = new Map(epics.map((epic) => [epic.id, epic.color]));

  return (
    <section className="board-timeline" aria-label={t("Timeline")} ref={region}>
      <div className="board-timeline-tools" role="group" aria-label={t("Timeline options")}>
        <SegmentedControl<TimelineZoom>
          label={t("Timeline zoom")}
          value={zoom}
          onChange={(value) => change({ zoom: value })}
          options={[
            { value: "day", label: t("Day") },
            { value: "week", label: t("Week") },
            { value: "month", label: t("Month") },
          ]}
        />
        <Select
          label={t("Group timeline by")}
          value={group}
          onChange={(event) => change({ group: event.target.value as TimelineGroup })}
        >
          <option value="epic">{t("Epic")}</option>
          <option value="status">{t("Status")}</option>
        </Select>
        <p className="board-timeline-legend">
          {t("Bars run from the first planned work session (or the day the task was created) to the due date.")}
        </p>
      </div>
      {error && (
        <p className="board-timeline-error">{t("Couldn't read the planned work sessions: {error}", { error })}</p>
      )}
      {rows.length === 0 ? (
        <p className="planner-empty">{t("No tasks with a due date or planned work sessions match.")}</p>
      ) : (
        <div className="board-timeline-scroll" ref={scroller}>
          <div className="board-timeline-canvas" style={{ width: LABEL + width }}>
            <div className="board-timeline-axis" aria-hidden="true">
              <div className="board-timeline-corner" style={{ width: LABEL }}>
                {t("Task")}
              </div>
              <div className="board-timeline-ticks" style={{ width }}>
                {ticks.map((tick) => (
                  <span key={tick.day} className="board-timeline-tick" style={{ left: tick.offset * dayWidth }}>
                    {tick.label}
                  </span>
                ))}
              </div>
            </div>
            <div className="board-timeline-body" style={{ height: bodyHeight }}>
              <div
                className="board-timeline-grid"
                aria-hidden="true"
                style={{
                  left: LABEL,
                  width,
                  backgroundImage: `repeating-linear-gradient(to right, var(--mds-border) 0 1px, transparent 1px ${
                    (zoom === "day" ? 1 : zoom === "week" ? 7 : 30) * dayWidth
                  }px)`,
                  backgroundPositionX: ticks[0] ? ticks[0].offset * dayWidth : 0,
                }}
              />
              <div
                className="board-timeline-today"
                aria-hidden="true"
                style={{ left: LABEL + x(today) + dayWidth / 2 }}
              />
              <svg
                className="board-timeline-arrows"
                aria-hidden="true"
                width={width}
                height={bodyHeight}
                style={{ left: LABEL }}
              >
                <defs>
                  <marker
                    id="timeline-arrow"
                    viewBox="0 0 8 8"
                    refX="7"
                    refY="4"
                    markerWidth="7"
                    markerHeight="7"
                    orient="auto"
                  >
                    <path d="M0,0 L8,4 L0,8 z" className="board-timeline-arrowhead" />
                  </marker>
                  <marker
                    id="timeline-arrow-late"
                    viewBox="0 0 8 8"
                    refX="7"
                    refY="4"
                    markerWidth="7"
                    markerHeight="7"
                    orient="auto"
                  >
                    <path d="M0,0 L8,4 L0,8 z" className="board-timeline-arrowhead late" />
                  </marker>
                </defs>
                {arrows.map((arrow) => (
                  <path
                    key={arrow.key}
                    data-arrow={arrow.key}
                    className={arrow.late ? "board-timeline-arrow late" : "board-timeline-arrow"}
                    d={arrow.d}
                    markerEnd={`url(#${arrow.late ? "timeline-arrow-late" : "timeline-arrow"})`}
                  />
                ))}
              </svg>
              {sections.map((section) => (
                <div key={section.id} role="group" aria-label={section.title}>
                  <h3 className="board-timeline-section" style={{ height: SECTION, width: LABEL + width }}>
                    {section.color && (
                      <span
                        className="board-timeline-swatch"
                        style={{ background: section.color }}
                        aria-hidden="true"
                      />
                    )}
                    <span>{section.title}</span>
                  </h3>
                  {section.rows.map((row) => {
                    const { task, range } = row;
                    const late = lateText(row.late);
                    const label = [
                      task.title,
                      tc("a timeline bar's dates", "{start} to {end}", {
                        start: shortDay(range.start, today),
                        end: shortDay(range.end, today),
                      }),
                      range.endFrom === "due"
                        ? tc("a timeline bar's due date", "due {date}", { date: shortDay(range.end, today) })
                        : tc("a timeline bar's due date", "no due date"),
                      statusTitle(task.status),
                      row.overdue ? tc("a timeline bar's state", "overdue") : "",
                      range.startsAfterDue ? tc("a timeline bar's state", "work planned after the due date") : "",
                      late,
                    ]
                      .filter(Boolean)
                      .join(", ");
                    const color = epicColor.get(task.epic_id ?? "") ?? "var(--mds-accent)";
                    return (
                      <div
                        key={task.id}
                        className="board-timeline-row"
                        data-task-row={task.id}
                        style={{ height: ROW, width: LABEL + width }}
                      >
                        {/** biome-ignore lint/a11y/noNoninteractiveElementInteractions: a11y baseline */}
                        {/** biome-ignore lint/a11y/noStaticElementInteractions: a11y baseline */}
                        {/** biome-ignore lint/a11y/useKeyWithClickEvents: a11y baseline */}
                        <div
                          className="board-timeline-label"
                          style={{ width: LABEL, paddingLeft: 12 + row.depth * 14 }}
                          title={task.title}
                          onClick={() => onOpen(task.id)}
                        >
                          {row.late.length > 0 && <AlertTriangle size={13} aria-hidden="true" className="late-icon" />}
                          <span className={task.status === "done" ? "done" : undefined}>{task.title}</span>
                        </div>
                        <button
                          type="button"
                          ref={keep(task.id)}
                          className={[
                            "board-timeline-bar",
                            row.late.length ? "late" : "",
                            outside(row) ? "outside" : "",
                            row.overdue ? "overdue" : "",
                            task.status === "done" ? "done" : "",
                            selectedId === task.id ? "selected" : "",
                          ]
                            .filter(Boolean)
                            .join(" ")}
                          data-task-id={task.id}
                          aria-label={label}
                          aria-current={selectedId === task.id ? "true" : undefined}
                          title={label}
                          style={{
                            left: LABEL + x(range.start),
                            width: Math.max(dayWidth, (daysBetween(range.start, range.end) + 1) * dayWidth),
                            ["--bar-color" as string]: color,
                          }}
                          onClick={() => onOpen(task.id)}
                          onKeyDown={(event) => onKeyDown(event, task.id)}
                        >
                          <span className="board-timeline-bar-text">{task.title}</span>
                        </button>
                      </div>
                    );
                  })}
                </div>
              ))}
            </div>
          </div>
        </div>
      )}
      {undated.length > 0 && (
        <section className="board-timeline-undated" aria-labelledby="board-timeline-undated">
          <h3 id="board-timeline-undated">{t("No dates ({count})", { count: undated.length })}</h3>
          <p className="panel-meta">{t("These tasks have no due date and no planned work session yet.")}</p>
          <ul>
            {undated.map((task) => (
              <li key={task.id}>
                <button
                  type="button"
                  ref={keep(task.id)}
                  data-task-id={task.id}
                  className={selectedId === task.id ? "selected" : undefined}
                  aria-current={selectedId === task.id ? "true" : undefined}
                  onClick={() => onOpen(task.id)}
                  onKeyDown={(event) => onKeyDown(event, task.id)}
                >
                  {task.title}
                  <span className="panel-meta"> · {statusTitle(task.status)}</span>
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}
    </section>
  );
}
