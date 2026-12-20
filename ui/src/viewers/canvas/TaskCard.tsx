// A canvas card that shows a Board task, live: its title, status, epic, due date and subtasks follow
// the Board. Double-click opens the task on the Board. The card's `text` keeps the title for other apps.

import { useEffect, type ReactNode } from "react";
import { NodeResizer } from "@xyflow/react";
import { KanbanSquare, Lock } from "lucide-react";
import { useVault } from "../../state/vault";
import { openBoardTask } from "../../state/boardTask";
import { PLANNER_STATUSES } from "../../views/planner/plannerModel";
import { useBoardTasks, taskView, watchBoardTasks } from "./taskCards";
import type { CanvasNode } from "./jsonCanvas";

/** Shows the tasks of the open vault while mounted (see `watchBoardTasks`). */
export function useWatchBoardTasks() {
  const root = useVault((s) => s.vault?.root ?? "");
  useEffect(() => (root ? watchBoardTasks(root) : undefined), [root]);
}

const dueLabel = (due: string) => {
  const date = new Date(`${due}T00:00:00`);
  return Number.isNaN(date.getTime()) ? due : date.toLocaleDateString(undefined, { month: "short", day: "numeric" });
};

export function TaskCard({
  node,
  selected,
  color,
  locked,
  handles,
}: {
  node: CanvasNode;
  selected: boolean;
  color: string | undefined;
  locked: boolean;
  handles: ReactNode;
}) {
  useWatchBoardTasks();
  const id = node.task as string;
  const board = useBoardTasks();
  const view = taskView(board, id);
  const stored = (node.text ?? "").trim();
  const title = view.kind === "task" ? view.task.title : stored || "Board task";
  const note =
    view.kind === "missing"
      ? "Task not found"
      : view.kind === "unavailable"
        ? "Board unavailable"
        : view.kind === "task" && view.lifecycle !== "active"
          ? view.lifecycle === "trash"
            ? "Deleted"
            : "Archived"
          : null;
  return (
    <>
      {/** biome-ignore lint/a11y/noNoninteractiveElementInteractions: a11y baseline */}
      {/** biome-ignore lint/a11y/noStaticElementInteractions: a11y baseline */}
      <div
        className={`canvas-card canvas-task-card ${selected ? "selected" : ""} ${note ? "task-card-gone" : ""}`}
        style={color ? { borderColor: color, ["--card-tint" as string]: color } : undefined}
        title="Double-click to open on the Board"
        onDoubleClick={(e) => {
          e.stopPropagation();
          openBoardTask(id);
        }}
      >
        {locked && (
          <span className="canvas-lock" title="Locked: unlock it from its menu to move, resize or delete it">
            <Lock size={12} aria-label="Locked" />
          </span>
        )}
        <div className="task-card-head">
          <KanbanSquare size={13} aria-hidden="true" />
          {view.kind === "task" && view.epic ? (
            <span className="task-card-epic" style={view.epic.color ? { color: view.epic.color } : undefined}>
              {view.epic.title}
            </span>
          ) : (
            <span className="task-card-epic">Board task</span>
          )}
        </div>
        <div className="task-card-title">{title}</div>
        <div className="task-card-meta">
          {note ? (
            <span className="task-card-note">{note}</span>
          ) : view.kind === "task" ? (
            <>
              <span className="task-card-status" data-status={view.task.status}>
                {PLANNER_STATUSES.find((s) => s.id === view.task.status)?.title ?? view.task.status}
              </span>
              {view.task.due_date && <span className="task-card-due">Due {dueLabel(view.task.due_date)}</span>}
              {view.subtasks.total > 0 && (
                <span className="task-card-subtasks">
                  {view.subtasks.done}/{view.subtasks.total} subtasks
                </span>
              )}
            </>
          ) : null}
        </div>
      </div>
      {/* Outside the card's box, which clips: see Card in CanvasEditor. */}
      <NodeResizer
        isVisible={selected && !locked}
        minWidth={160}
        minHeight={80}
        lineClassName="canvas-resize-line"
        handleClassName="canvas-resize-handle"
      />
      {handles}
    </>
  );
}
