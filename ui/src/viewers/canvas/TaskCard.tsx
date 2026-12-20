// A canvas card that shows a Board task, live: its title, status, epic, due date and subtasks follow
// the Board. Double-click opens the task on the Board. The card's `text` keeps the title for other apps.

import { useEffect, type ReactNode } from "react";
import { NodeResizer } from "@xyflow/react";
import { KanbanSquare, Lock } from "lucide-react";
import { useVault } from "../../state/vault";
import { openBoardTask } from "../../state/boardTask";
import { statusTitle } from "../../views/planner/plannerModel";
import { useBoardTasks, taskView, watchBoardTasks } from "./taskCards";
import type { CanvasNode } from "./jsonCanvas";
import { t, tc, tn } from "../../i18n";
import { date as formatDate } from "../../i18n/format";

/** Shows the tasks of the open vault while mounted (see `watchBoardTasks`). */
export function useWatchBoardTasks() {
  const root = useVault((s) => s.vault?.root ?? "");
  useEffect(() => (root ? watchBoardTasks(root) : undefined), [root]);
}

const dueLabel = (due: string) => {
  const date = new Date(`${due}T00:00:00`);
  return Number.isNaN(date.getTime()) ? due : formatDate(date, { month: "short", day: "numeric" });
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
  const title = view.kind === "task" ? view.task.title : stored || t("Board task");
  const note =
    view.kind === "missing"
      ? t("Task not found")
      : view.kind === "unavailable"
        ? t("Board unavailable")
        : view.kind === "task" && view.lifecycle !== "active"
          ? view.lifecycle === "trash"
            ? tc("task state", "Deleted")
            : tc("task state", "Archived")
          : null;
  return (
    <>
      {/** biome-ignore lint/a11y/noNoninteractiveElementInteractions: a11y baseline */}
      {/** biome-ignore lint/a11y/noStaticElementInteractions: a11y baseline */}
      <div
        className={`canvas-card canvas-task-card ${selected ? "selected" : ""} ${note ? "task-card-gone" : ""}`}
        style={color ? { borderColor: color, ["--card-tint" as string]: color } : undefined}
        title={t("Double-click to open on the Board")}
        onDoubleClick={(e) => {
          e.stopPropagation();
          openBoardTask(id);
        }}
      >
        {locked && (
          <span className="canvas-lock" title={t("Locked: unlock it from its menu to move, resize or delete it")}>
            <Lock size={12} aria-label={t("Locked")} />
          </span>
        )}
        <div className="task-card-head">
          <KanbanSquare size={13} aria-hidden="true" />
          {view.kind === "task" && view.epic ? (
            <span className="task-card-epic" style={view.epic.color ? { color: view.epic.color } : undefined}>
              {view.epic.title}
            </span>
          ) : (
            <span className="task-card-epic">{t("Board task")}</span>
          )}
        </div>
        <div className="task-card-title">{title}</div>
        <div className="task-card-meta">
          {note ? (
            <span className="task-card-note">{note}</span>
          ) : view.kind === "task" ? (
            <>
              <span className="task-card-status" data-status={view.task.status}>
                {statusTitle(view.task.status)}
              </span>
              {view.task.due_date && (
                <span className="task-card-due">{t("Due {dueLabel}", { dueLabel: dueLabel(view.task.due_date) })}</span>
              )}
              {view.subtasks.total > 0 && (
                <span className="task-card-subtasks">
                  {tn(view.subtasks.total, "{done}/{count} subtasks", "{done}/{count} subtasks", {
                    done: view.subtasks.done,
                  })}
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
