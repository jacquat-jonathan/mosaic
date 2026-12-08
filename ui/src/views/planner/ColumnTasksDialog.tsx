import { useRef, useState, type RefObject } from "react";
import { Button, Dialog } from "../../design-system/components";
import type { PlannerTask } from "../../ipc/types";
import { DesignSystemScope } from "../DesignSystemScope";

/** One bulk action offered for the tasks picked in a board column. */
export type ColumnTaskAction = {
  id: string;
  /** Button text for the number of picked tasks, such as "Archive 3 tasks". */
  label(count: number): string;
  primary?: boolean;
  run(tasks: PlannerTask[]): Promise<void>;
};

const plural = (count: number) => `${count} task${count === 1 ? "" : "s"}`;

/** Put the picked tasks in the to-do list; tasks already there are skipped. */
export const addToTodoAction = (run: ColumnTaskAction["run"]): ColumnTaskAction => ({
  id: "todo",
  label: (count) => `Add ${plural(count)} to to-do list`,
  run,
});

/** The default bulk action: archive the picked tasks and leave their epic as it is. */
export const archiveAction = (run: ColumnTaskAction["run"]): ColumnTaskAction => ({
  id: "archive",
  label: (count) => `Archive ${plural(count)}`,
  primary: true,
  run,
});

/**
 * Pick some or all of the tasks of one board column (an epic and a status) and act on them.
 * Every task starts picked, so "archive all done tasks of this epic" is a single confirmation.
 */
export function ColumnTasksDialog({
  title,
  tasks,
  actions,
  onClose,
  returnFocusRef,
}: {
  title: string;
  tasks: PlannerTask[];
  actions: ColumnTaskAction[];
  onClose(): void;
  returnFocusRef?: RefObject<HTMLElement | null>;
}) {
  const [picked, setPicked] = useState(() => new Set(tasks.map((task) => task.id)));
  const [busy, setBusy] = useState(false);
  const first = useRef<HTMLButtonElement>(null);
  const chosen = tasks.filter((task) => picked.has(task.id));
  const toggle = (id: string, on: boolean) =>
    setPicked((current) => {
      const next = new Set(current);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });
  const run = async (action: ColumnTaskAction) => {
    if (!chosen.length || busy) return;
    setBusy(true);
    try {
      await action.run(chosen);
    } finally {
      setBusy(false);
      onClose();
    }
  };
  return (
    <DesignSystemScope className="column-tasks-scope">
      <Dialog
        open
        title={title}
        description="Pick the tasks to act on. Archiving takes subtasks along and leaves the epic as it is."
        onClose={onClose}
        dismissible={!busy}
        returnFocusRef={returnFocusRef}
        initialFocusRef={first}
        actions={
          <>
            <Button variant="secondary" disabled={busy} onClick={onClose}>
              Cancel
            </Button>
            {actions.map((action) => (
              <Button
                key={action.id}
                variant={action.primary ? "primary" : "secondary"}
                disabled={busy || !chosen.length}
                onClick={() => void run(action)}
              >
                {action.label(chosen.length)}
              </Button>
            ))}
          </>
        }
      >
        <div className="column-tasks-select" role="group" aria-label="Selection">
          <Button
            ref={first}
            disabled={busy || picked.size === tasks.length}
            onClick={() => setPicked(new Set(tasks.map((task) => task.id)))}
          >
            Select all
          </Button>
          <Button disabled={busy || !picked.size} onClick={() => setPicked(new Set())}>
            Select none
          </Button>
          <span role="status">
            {chosen.length} of {plural(tasks.length)} selected
          </span>
        </div>
        <ul className="column-tasks-list">
          {tasks.map((task) => (
            <li key={task.id}>
              <label>
                <input
                  type="checkbox"
                  checked={picked.has(task.id)}
                  disabled={busy}
                  onChange={(event) => toggle(task.id, event.target.checked)}
                />
                <span>{task.title}</span>
              </label>
            </li>
          ))}
        </ul>
      </Dialog>
    </DesignSystemScope>
  );
}
