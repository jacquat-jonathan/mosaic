import { useEffect, useMemo, useRef, useState, type CSSProperties, type DragEvent } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import type { PlannerEpic, PlannerTask } from "../../ipc/types";
import { isCompactCalendarWidth, sessionHours } from "./calendarModel";
import { openTaskGroups, type OpenTaskNode } from "./unscheduledTaskModel";
import { t, tc } from "../../i18n";

export type TaskDragPreview = { label: string; color: string; grabOffsetPx: number; durationHours: number };
export const TASK_DRAG = "application/x-mosaic-unscheduled-task";
export function UnscheduledTray({
  tasks,
  epics,
  onSchedule,
  onChooseTime,
  onDragPreview,
  designSystem = false,
}: {
  tasks: PlannerTask[];
  epics: PlannerEpic[];
  onSchedule(task: PlannerTask): void;
  /** S on a task: asks for the day and time, where a drag would point at them. */
  onChooseTime?(task: PlannerTask, from: HTMLElement): void;
  onDragPreview?(preview: TaskDragPreview | null): void;
  designSystem?: boolean;
}) {
  const trayRef = useRef<HTMLElement>(null);
  const [manuallyCollapsed, setManuallyCollapsed] = useState(false),
    [compact, setCompact] = useState(false),
    [compactExpanded, setCompactExpanded] = useState(false),
    [search, setSearch] = useState(""),
    [epic, setEpic] = useState("");
  useEffect(() => {
    const container = trayRef.current?.parentElement;
    if (!container || typeof ResizeObserver === "undefined") return;
    const update = (width: number) => setCompact(isCompactCalendarWidth(width));
    update(container.getBoundingClientRect().width);
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (entry) update(entry.contentRect.width);
    });
    observer.observe(container);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    if (compact) setCompactExpanded(false);
  }, [compact]);
  const collapsed = compact ? !compactExpanded : manuallyCollapsed;
  const epicById = useMemo(() => new Map(epics.map((item) => [item.id, item])), [epics]);
  const groups = useMemo(() => openTaskGroups(tasks, epics, search, epic), [tasks, epics, search, epic]);
  const shownCount = groups.reduce((sum, group) => sum + group.count, 0);
  const drag = (event: DragEvent, task: PlannerTask) => {
    event.dataTransfer.setData(TASK_DRAG, task.id);
    event.dataTransfer.effectAllowed = "copy";
    onDragPreview?.({
      label: task.title,
      color: epicById.get(task.epic_id ?? "")?.color ?? "var(--accent)",
      grabOffsetPx: Math.max(0, event.clientY - event.currentTarget.getBoundingClientRect().top),
      durationHours: sessionHours(task.estimate_minutes),
    });
  };
  const renderTask = (node: OpenTaskNode) => (
    <li key={node.task.id}>
      {/** biome-ignore lint/a11y/noNoninteractiveElementInteractions: a11y baseline */}
      {/** biome-ignore lint/a11y/noStaticElementInteractions: a11y baseline */}
      <div
        className="unscheduled-task-card"
        data-task-id={node.task.id}
        draggable
        onDragStart={(event) => {
          event.stopPropagation();
          drag(event, node.task);
        }}
        onDragEnd={() => onDragPreview?.(null)}
      >
        <button
          type="button"
          className="mds-button"
          aria-keyshortcuts={onChooseTime ? "S" : undefined}
          title={onChooseTime ? t("Schedule at 9:00 on the day shown. Press S to choose the day and time.") : undefined}
          onClick={() => onSchedule(node.task)}
          onKeyDown={(event) => {
            if (!onChooseTime || event.altKey || event.metaKey || event.ctrlKey || event.key.toLowerCase() !== "s")
              return;
            event.preventDefault();
            onChooseTime(node.task, event.currentTarget);
          }}
        >
          <strong>{node.task.title}</strong>
          <span>
            {node.task.estimate_minutes
              ? t("{estimate_minutes} min", { estimate_minutes: node.task.estimate_minutes })
              : t("1 hour")}
            {node.task.due_date ? ` · ${tc("task", "due {date}", { date: node.task.due_date })}` : ""}
          </span>
        </button>
      </div>
      {node.children.length > 0 && (
        <ul className="unscheduled-subtasks" aria-label={t("Subtasks of {title}", { title: node.task.title })}>
          {node.children.map(renderTask)}
        </ul>
      )}
    </li>
  );
  const toggle = () => (compact ? setCompactExpanded((value) => !value) : setManuallyCollapsed((value) => !value));
  return (
    <aside ref={trayRef} className={`unscheduled-tray ${compact ? "compact" : ""} ${collapsed ? "collapsed" : ""}`}>
      <header>
        <button
          type="button"
          className="mds-button mds-icon-button"
          aria-label={collapsed ? t("Show open tasks") : t("Hide open tasks")}
          aria-expanded={!collapsed}
          onClick={toggle}
        >
          {designSystem ? collapsed ? <ChevronRight size={16} /> : <ChevronDown size={16} /> : collapsed ? "▸" : "▾"}
        </button>
        <h3>{tc("heading of the tasks not done yet", "Open tasks")}</h3>
        <span className="panel-meta">{shownCount}</span>
      </header>
      {!collapsed && (
        <>
          <div className="unscheduled-filters">
            <input
              className="mds-input"
              type="search"
              aria-label={t("Search open tasks")}
              placeholder={t("Search tasks…")}
              value={search}
              onChange={(event) => setSearch(event.target.value)}
            />
            <select
              className="mds-input"
              aria-label={t("Filter open tasks by epic")}
              value={epic}
              onChange={(event) => setEpic(event.target.value)}
            >
              <option value="">{t("All epics")}</option>
              <option value="__none">{t("Unassigned")}</option>
              {epics.map((item) => (
                <option value={item.id} key={item.id}>
                  {item.title}
                </option>
              ))}
            </select>
          </div>
          <div className="unscheduled-groups">
            {groups.map((group) => (
              <section key={group.id}>
                <h4>
                  <i style={{ background: group.color }} />
                  {group.title}
                  <span>{group.count}</span>
                </h4>
                {group.sections.map((status) => (
                  <div
                    className="unscheduled-status"
                    key={status.id}
                    style={{ "--task-color": group.color } as CSSProperties}
                  >
                    <h5>{status.title}</h5>
                    <ul aria-label={`${group.title}: ${status.title}`}>{status.nodes.map(renderTask)}</ul>
                  </div>
                ))}
              </section>
            ))}
          </div>
          {!shownCount && <p className="panel-meta">{t("All tasks are done.")}</p>}
        </>
      )}
    </aside>
  );
}
