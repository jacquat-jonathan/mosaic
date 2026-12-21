import { useEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { Button, IconButton, Notice, Select, TextArea, TextField } from "../../design-system/components";
import { ArrowDown, ArrowUp, Check, GripVertical, X } from "lucide-react";
import { DesignSystemScope } from "../DesignSystemScope";
import { useVault } from "../../state/vault";
import "./plannerEditor.css";
import { api } from "../../ipc/api";
import {
  errorMessage,
  isCoreError,
  type PlannerEpic,
  type PlannerTask,
  type PlannerTaskStatus,
  type RunSubject,
} from "../../ipc/types";
import { runWorkflowItem } from "../../state/runOn";
import { showMenuWhenReady, useUi } from "../../state/ui";
import {
  descendants,
  openSubtaskCount,
  PLANNER_STATUSES,
  reorderTasks,
  taskChildren,
  taskLifecycles,
  taskPath,
  tasksWaitingOn,
  statusTitle,
} from "./plannerModel";
import { repeatChoices } from "./taskRepeat";
import { ActivityTimeline } from "./ActivityTimeline";
import { isoDay } from "./calendarModel";
import { ReminderPicker } from "./ReminderPicker";
import { sessionGeneration } from "../../state/vaultSession";
import { t, tn, tc } from "../../i18n";

/** The editor's unsaved edits, while it has some. */
export interface TaskDraft {
  /** Whether the fields still differ from the task as last loaded or saved. */
  dirty(): boolean;
  /** True when there is nothing to lose, or once the person chose to discard the edits. */
  leave(): Promise<boolean>;
}

interface Fields {
  title: string;
  description: string;
  due: string;
  estimate: string;
}

const fieldsOf = (task: PlannerTask): Fields => ({
  title: task.title,
  description: task.description,
  due: task.due_date ?? "",
  estimate: task.estimate_minutes?.toString() ?? "",
});

const differs = (a: Fields, b: Fields) =>
  a.title !== b.title || a.description !== b.description || a.due !== b.due || a.estimate !== b.estimate;

export function TaskEditor({
  task,
  epics,
  tasks,
  onChanged,
  onClose,
  onReload,
  onSelect,
  onDraft,
}: {
  task: PlannerTask;
  epics: PlannerEpic[];
  tasks: PlannerTask[];
  onChanged(task: PlannerTask | null): void;
  onClose(): void;
  onReload(): void;
  onSelect?(id: string): void;
  /** Called with the draft once the fields are edited, and with `null` once they no longer are. */
  onDraft?(draft: TaskDraft | null): void;
}) {
  /** The vault activation this editor opened in: its changes are refused once another one is active. */
  const [generation] = useState(sessionGeneration);
  const root = useVault((state) => state.vault?.root);
  const identity = `${root}/${task.id}/${task.revision}`;
  const activeIdentity = useRef(identity),
    live = useRef(true),
    writing = useRef(false),
    choosing = useRef(false);
  activeIdentity.current = identity;
  const current = () => live.current && activeIdentity.current === identity && root === useVault.getState().vault?.root;
  const titleInput = useRef<HTMLInputElement>(null),
    closeButton = useRef<HTMLButtonElement>(null),
    runButton = useRef<HTMLButtonElement>(null);
  const [decision, setDecision] = useState(false),
    [draggedSubtask, setDraggedSubtask] = useState<string | null>(null),
    [subtaskDrop, setSubtaskDrop] = useState<{ id: string; after: boolean } | null>(null);
  const hierarchy = useMemo(() => taskChildren(tasks), [tasks]);
  const lifecycles = useMemo(() => taskLifecycles(tasks, epics), [tasks, epics]);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  useEffect(() => {
    (titleInput.current?.disabled ? closeButton.current : titleInput.current)?.focus();
  }, [task.id]);
  const [title, setTitle] = useState(task.title),
    [description, setDescription] = useState(task.description),
    [due, setDue] = useState(task.due_date ?? ""),
    [estimate, setEstimate] = useState(task.estimate_minutes?.toString() ?? "");
  const [busy, setBusy] = useState(false),
    [error, setError] = useState<string | null>(null),
    [conflict, setConflict] = useState(false),
    // Whether this task is in the to-do list; null until known.
    [listed, setListed] = useState<boolean | null>(null);
  useEffect(() => {
    let live = true;
    setListed(null);
    api.plannerTodos(generation).then(
      (todos) => live && setListed(todos.some((todo) => todo.task_id === task.id)),
      () => live && setListed(false),
    );
    return () => {
      live = false;
    };
  }, [task.id, generation]);
  const addToTodo = async () => {
    await api.createPlannerTodo({ title: "", task_id: task.id }, generation);
    if (current()) setListed(true);
  };
  /** The revision this editor wrote last: the Board reloading it doesn't clear a later write's error. */
  const wrote = useRef<number | null>(null);
  /** The revision the fields were loaded from, and their values then. A save expects this revision. */
  const base = useRef({ id: task.id, revision: task.revision, fields: fieldsOf(task) });
  // biome-ignore lint/correctness/useExhaustiveDependencies: the form resets only when another task, or a newer revision of it, arrives
  useEffect(() => {
    const next = fieldsOf(task),
      own = task.revision === wrote.current,
      dirty = base.current.id === task.id && differs(fields.current, base.current.fields);
    if (!dirty) {
      setTitle(next.title);
      setDescription(next.description);
      setDue(next.due);
      setEstimate(next.estimate);
      base.current = { id: task.id, revision: task.revision, fields: next };
    } else if (!differs(next, base.current.fields)) {
      // The new revision left the edited fields as they were (a move, a reminder, a parent's move):
      // the unsaved edits apply to it unchanged.
      base.current = { id: task.id, revision: task.revision, fields: next };
    }
    if (own) return;
    setError(null);
    // Unsaved edits to fields that changed elsewhere stay, and saving them reports the conflict.
    setConflict(dirty && base.current.revision !== task.revision);
  }, [task.id, task.revision]);
  /**
   * Returns the written task, or `null` if nothing was written. `still` says whether the editor
   * still shows the task this write is for; by default, the revision it showed when the write began.
   */
  const run = async (
    action: () => Promise<PlannerTask>,
    remove = false,
    still: () => boolean = current,
  ): Promise<PlannerTask | null> => {
    if (writing.current || !still()) return null;
    writing.current = true;
    setBusy(true);
    setError(null);
    setConflict(false);
    const previousFocus = document.activeElement as HTMLElement | null;
    try {
      const value = await action();
      wrote.current = value.revision;
      if (still()) onChanged(remove ? null : value);
      return value;
    } catch (e) {
      if (still()) {
        setError(errorMessage(e));
        setConflict(isCoreError(e) && e.code === "conflict");
      }
      return null;
    } finally {
      writing.current = false;
      if (live.current) setBusy(false);
      if (still())
        setTimeout(() => {
          if (
            previousFocus?.isConnected &&
            (document.activeElement === document.body || document.activeElement === previousFocus)
          )
            previousFocus.focus();
        }, 0);
    }
  };
  const decide = async (action: () => Promise<unknown>) => {
    if (choosing.current || writing.current || !current()) return;
    choosing.current = true;
    setDecision(true);
    const previousFocus = document.activeElement as HTMLElement | null;
    try {
      await action();
    } catch (reason) {
      if (current()) setError(errorMessage(reason));
    } finally {
      choosing.current = false;
      if (live.current) setDecision(false);
      if (current())
        setTimeout(() => {
          if (previousFocus?.isConnected && document.activeElement === document.body) previousFocus.focus();
        }, 0);
    }
  };
  const save = async () => {
    const value = await run(() =>
      api.updatePlannerTask(
        task.id,
        {
          expected_revision: base.current.revision,
          title,
          description,
          due_date: due || null,
          clear_due_date: !due,
          estimate_minutes: estimate ? Number(estimate) : null,
          clear_estimate: !estimate,
        },
        generation,
      ),
    );
    // The Board reloads the task later: until then the saved task is the one the fields compare with.
    if (value && live.current) {
      known.current = value;
      base.current = { id: value.id, revision: value.revision, fields: fieldsOf(value) };
      setSaved(value);
    }
    return value;
  };
  const [saved, setSaved] = useState<PlannerTask | null>(null);
  /** The task as last loaded or saved, whichever is newer. */
  const latest = saved && saved.id === task.id && saved.revision > task.revision ? saved : task;
  const known = useRef(latest);
  known.current = latest;
  const fields = useRef<Fields>({ title, description, due, estimate });
  fields.current = { title, description, due, estimate };
  /**
   * The outermost task above this subtask that is archived or deleted: the subtask went to the
   * Archive or Deleted view with it, and can be edited again once it is restored. (A task in an
   * archived epic stays editable: archiving an epic leaves its tasks alone.)
   */
  const hiddenParent = useMemo(() => {
    const byId = new Map(tasks.map((t) => [t.id, t]));
    const seen = new Set<string>();
    let found: PlannerTask | null = null;
    for (
      let up = task.parent_id ? byId.get(task.parent_id) : undefined;
      up && !seen.has(up.id);
      up = up.parent_id ? byId.get(up.parent_id) : undefined
    ) {
      seen.add(up.id);
      if (up.archived_at || up.trashed_at) found = up;
    }
    return found;
  }, [task.parent_id, tasks]);
  const readOnly = !!task.archived_at || !!task.trashed_at || !!hiddenParent;
  const edited = !readOnly && differs(fields.current, fieldsOf(latest));
  const asking = useRef<Promise<boolean> | null>(null);
  const leave = (): Promise<boolean> => {
    if (!live.current || readOnly || !differs(fields.current, fieldsOf(known.current))) return Promise.resolve(true);
    // The edits are being saved: stay to see whether that worked.
    if (writing.current) return Promise.resolve(false);
    if (asking.current) return asking.current;
    const opener = document.activeElement as HTMLElement | null;
    asking.current = useUi
      .getState()
      .ask({
        title: t("Discard task changes?"),
        body: t('Your changes to "{title}" have not been saved.', { title: known.current.title }),
        confirmLabel: t("Discard changes"),
        danger: true,
      })
      .then((ok) => {
        asking.current = null;
        if (opener?.isConnected) opener.focus({ preventScroll: true });
        if (ok && live.current) {
          const original = fieldsOf(known.current);
          base.current = { id: known.current.id, revision: known.current.revision, fields: original };
          setConflict(false);
          fields.current = original;
          setTitle(original.title);
          setDescription(original.description);
          setDue(original.due);
          setEstimate(original.estimate);
        }
        return ok;
      });
    return asking.current;
  };
  const latestLeave = useRef(leave),
    latestDirty = useRef((): boolean => false);
  latestLeave.current = leave;
  latestDirty.current = () => live.current && !readOnly && differs(fields.current, fieldsOf(known.current));
  // One object for the editor's life, so the Board can hold on to it.
  const [draft] = useState<TaskDraft>(() => ({
    dirty: () => latestDirty.current(),
    leave: () => latestLeave.current(),
  }));
  const latestOnDraft = useRef(onDraft);
  latestOnDraft.current = onDraft;
  useEffect(() => {
    if (!edited) return;
    latestOnDraft.current?.(draft);
    return () => latestOnDraft.current?.(null);
  }, [edited, draft]);
  /** Saves the edits for the menu entry just chosen. `null` if they couldn't be saved. */
  const prepareRun = async (): Promise<RunSubject | null> => {
    let saved: PlannerTask | null = latest;
    if (edited) {
      // The menu item that has the focus is going away.
      runButton.current?.focus();
      saved = await save();
      if (!saved) return null;
      // Saving disabled the button. The question returns the focus to whatever has it when it opens.
      flushSync(() => setBusy(false));
      if (document.activeElement === document.body) runButton.current?.focus();
    }
    return { kind: "task", id: saved.id, title: saved.title };
  };
  // The task may change while the menu is open.
  const latestPrepareRun = useRef(prepareRun);
  latestPrepareRun.current = prepareRun;
  const showWorkflows = (trigger: HTMLElement) => {
    const bounds = trigger.getBoundingClientRect();
    const build = async () => {
      const subject: RunSubject = { kind: "task", id: task.id, title: task.title };
      const item = await runWorkflowItem(subject, () => latestPrepareRun.current());
      return item.children ?? [item];
    };
    void showMenuWhenReady(bounds.left, bounds.bottom + 4, build, trigger);
  };
  const futurePolicy = async () => {
    const future = (await api.plannerWorkSessions(task.id, false, generation)).filter(
      (session) =>
        (!session.all_day && session.start_value > new Date().toISOString()) ||
        (session.all_day && session.start_value > isoDay(new Date())),
    );
    if (!current()) return null;
    if (!future.length) return "cancel" as const;
    if (
      await useUi.getState().ask({
        title: t("Cancel future work sessions?"),
        body: tn(
          future.length,
          "{count} future session can be cancelled now.",
          "{count} future sessions can be cancelled now.",
        ),
        confirmLabel: t("Cancel sessions"),
      })
    )
      return "cancel" as const;
    if (!current()) return null;
    if (
      await useUi.getState().ask({
        title: t("Keep future work sessions?"),
        body: t("They will remain visible after this task is completed."),
        confirmLabel: t("Keep sessions"),
      })
    )
      return "keep" as const;
    return null;
  };
  const status = async (next: PlannerTaskStatus) => {
    if (next === task.status) return;
    if (next === "done") {
      const open = openSubtaskCount(tasks, task.id) > 0;
      if (
        open &&
        !(await useUi.getState().ask({
          title: t("Complete task with unfinished subtasks?"),
          body: t("The subtasks will remain incomplete."),
          confirmLabel: t("Complete task"),
        }))
      )
        return;
      if (!current()) return;
      const policy = await futurePolicy();
      if (!policy || !current()) return;
      return writeFrom((from) => api.completePlannerTask(from.id, from.revision, open, policy, generation));
    }
    if (task.status === "done") {
      return writeFrom(async (from, still) => {
        const reopened = await api.reopenPlannerTask(from.id, from.revision, generation);
        if (!still()) return reopened;
        return next === "new"
          ? reopened
          : api.movePlannerTask(
              reopened.id,
              {
                expected_revision: reopened.revision,
                epic_id: reopened.epic_id,
                parent_id: reopened.parent_id,
                status: next,
                position: reopened.position,
              },
              generation,
            );
      });
    }
    return writeFrom((from) =>
      api.movePlannerTask(
        from.id,
        {
          expected_revision: from.revision,
          epic_id: from.epic_id,
          parent_id: from.parent_id,
          status: next,
          position: from.position,
        },
        generation,
      ),
    );
  };
  /**
   * Writes a new revision of the task. Unsaved edits are saved first, so the new revision keeps them,
   * and `action` writes from the saved task.
   */
  const writeFrom = async (action: (from: PlannerTask, still: () => boolean) => Promise<PlannerTask>) => {
    let start: PlannerTask | null = latest;
    if (edited) start = await save();
    if (!start) return null;
    const from = start;
    let written = from.revision;
    // Saving the edits makes the Board reload this task: showing that revision, or the one the
    // action wrote, is still this task, so its result, error or conflict still shows.
    const still = () =>
      live.current &&
      root === useVault.getState().vault?.root &&
      [task.revision, from.revision, written].some(
        (revision) => activeIdentity.current === `${root}/${from.id}/${revision}`,
      );
    const value = await run(
      async () => {
        const next = await action(from, still);
        written = next.revision;
        return next;
      },
      false,
      still,
    );
    // The Board reloads the task later: until then the editor shows the written task.
    if (value && live.current) {
      known.current = value;
      setSaved(value);
    }
    return value;
  };
  /** Sets or removes the reminder. */
  const remind = (remindAt: string | null) =>
    writeFrom((from) => api.setPlannerTaskReminder(from.id, from.revision, remindAt, generation));
  /** Sets the repeat rule, or stops the task repeating with "". */
  const repeat = (rule: string) =>
    writeFrom((from) =>
      api.updatePlannerTask(
        from.id,
        {
          expected_revision: from.revision,
          clear_due_date: false,
          clear_estimate: false,
          ...(rule ? { recurrence_rule: rule } : { clear_recurrence: true }),
        },
        generation,
      ),
    );
  /** Asks which task this one waits on. Waiting doesn't change the task's revision. */
  const addBlocker = () => {
    const ancestors = new Set<string>();
    for (let parent = tasks.find((item) => item.id === task.parent_id); parent; ) {
      ancestors.add(parent.id);
      parent = tasks.find((item) => item.id === parent!.parent_id);
    }
    const below = new Set(descendants(tasks, task.id).map((item) => item.id));
    const candidates = tasks.filter(
      (item) =>
        item.id !== task.id &&
        !task.blocked_by?.includes(item.id) &&
        !ancestors.has(item.id) &&
        !below.has(item.id) &&
        !item.archived_at &&
        !item.trashed_at,
    );
    useUi.getState().openPicker({
      title: t("{title} waits on", { title: task.title }),
      placeholder: t("Find a task…"),
      hint: t("This task waits until the one you pick is done."),
      items: candidates.map((item) => ({
        id: item.id,
        label: taskPath(item, tasks),
        detail: statusTitle(item.status),
      })),
      onPick: (item) => void run(() => api.plannerAddTaskDependency(task.id, item.id, generation)),
    });
  };
  const removeBlocker = (id: string) => void run(() => api.plannerRemoveTaskDependency(task.id, id, generation));
  const moveEpic = async (epicId: string | null) => {
    let parent = task.parent_id;
    if (parent && epicId !== task.epic_id) {
      if (
        !(await useUi.getState().ask({
          title: t("Promote this subtask?"),
          body: t("Moving it to another epic makes it a top-level task."),
          confirmLabel: t("Promote and move"),
        }))
      )
        return;
      parent = null;
    }
    await writeFrom((from) =>
      api.movePlannerTask(
        from.id,
        {
          expected_revision: from.revision,
          epic_id: epicId,
          parent_id: parent,
          status: from.status,
          position: from.position,
        },
        generation,
      ),
    );
  };
  const archive = async () => {
    if (!(await useUi.getState().ask({ title: t("Archive task?"), body: task.title, confirmLabel: t("Archive") })))
      return;
    await run(() => api.archivePlannerTask(task.id, task.revision, generation), true);
  };
  const trash = async () => {
    if (
      !(await useUi.getState().ask({
        title: t("Delete task?"),
        body: t("It will move to Deleted and remain recoverable."),
        confirmLabel: t("Delete"),
      }))
    )
      return;
    await run(() => api.trashPlannerTask(task.id, task.revision, generation), true);
  };
  const addSubtask = async () => {
    const title = await useUi
      .getState()
      .askText({ title: t("New subtask"), value: "", placeholder: t("Part of {title}", { title: task.title }) });
    if (!title?.trim()) return;
    await run(async () => {
      await api.createPlannerTask(
        {
          epic_id: task.epic_id,
          parent_id: task.id,
          title: title.trim(),
          description: "",
          status: "new",
          due_date: null,
          estimate_minutes: null,
        },
        generation,
      );
      return task;
    });
  };

  const promote = async () => {
    if (
      !task.parent_id ||
      !(await useUi.getState().ask({
        title: t("Promote subtask?"),
        body: t("It will become a top-level task in the same epic."),
        confirmLabel: t("Promote"),
      }))
    )
      return;
    await writeFrom((from) =>
      api.movePlannerTask(
        from.id,
        {
          expected_revision: from.revision,
          epic_id: from.epic_id,
          parent_id: null,
          status: from.status,
          position: from.position + 1024,
        },
        generation,
      ),
    );
  };
  /** Moves the task past its neighbour in its column; the core renumbers the column when needed. */
  const reorder = (direction: -1 | 1) =>
    writeFrom((from) => {
      const column = tasks
          .filter(
            (item) =>
              item.id !== from.id &&
              item.epic_id === from.epic_id &&
              item.parent_id === from.parent_id &&
              // A subtask moves within its parent's list, which holds every status.
              (from.parent_id !== null || item.status === from.status),
          )
          .concat(from)
          .sort((a, b) => a.position - b.position || a.id.localeCompare(b.id)),
        index = column.findIndex((item) => item.id === from.id),
        before = direction === -1 ? column[index - 1] : column[index + 2],
        last = column[column.length - 1];
      if (direction === -1 ? index <= 0 : index >= column.length - 1) return Promise.resolve(from);
      return api.movePlannerTask(
        from.id,
        {
          expected_revision: from.revision,
          epic_id: from.epic_id,
          parent_id: from.parent_id,
          status: from.status,
          position: last.position + 1024,
          before_id: before?.id,
        },
        generation,
      );
    });
  const orderSubtask = (child: PlannerTask, beforeId: string | null) => {
    if (readOnly || disabled) return;
    const siblings = hierarchy.get(child.parent_id ?? "") ?? [];
    const next = reorderTasks(siblings, child.id, beforeId);
    const moved = next.find((item) => item.id === child.id);
    if (!moved || siblings.find((sibling) => sibling.id === child.id)?.position === moved.position) return;
    // One move: the core renumbers the siblings itself when there is no gap left before the target.
    void run(async () => {
      await api.movePlannerTask(
        child.id,
        {
          expected_revision: child.revision,
          epic_id: child.epic_id,
          parent_id: child.parent_id,
          status: child.status,
          position: moved.position,
          before_id: beforeId ?? undefined,
        },
        generation,
      );
      return task;
    });
  };
  const renderSubtasks = (parentId: string, parentTitle: string) => {
    const children = hierarchy.get(parentId) ?? [];
    if (!children.length) return null;
    return (
      <ul className="task-editor-subtask-list" aria-label={t("Subtasks of {parentTitle}", { parentTitle })}>
        {children.map((child, index) => (
          <li key={child.id}>
            {/** biome-ignore lint/a11y/noNoninteractiveElementInteractions: a11y baseline */}
            {/** biome-ignore lint/a11y/noStaticElementInteractions: a11y baseline */}
            <div
              className="task-editor-subtask-row"
              data-subtask-id={child.id}
              data-drop-position={subtaskDrop?.id === child.id ? (subtaskDrop.after ? "after" : "before") : undefined}
              onDragOver={(event) => {
                const source = tasks.find((item) => item.id === draggedSubtask);
                if (disabled || readOnly || !source || source.id === child.id || source.parent_id !== child.parent_id)
                  return;
                event.preventDefault();
                event.stopPropagation();
                event.dataTransfer.dropEffect = "move";
                const rect = event.currentTarget.getBoundingClientRect();
                setSubtaskDrop({ id: child.id, after: event.clientY >= rect.top + rect.height / 2 });
              }}
              onDragLeave={(event) => {
                if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setSubtaskDrop(null);
              }}
              onDrop={(event) => {
                event.preventDefault();
                event.stopPropagation();
                const source = tasks.find((item) => item.id === draggedSubtask);
                if (source && source.parent_id === child.parent_id && source.id !== child.id) {
                  const rect = event.currentTarget.getBoundingClientRect();
                  orderSubtask(
                    source,
                    event.clientY >= rect.top + rect.height / 2 ? (children[index + 1]?.id ?? null) : child.id,
                  );
                }
                setDraggedSubtask(null);
                setSubtaskDrop(null);
              }}
            >
              {!readOnly && (
                <IconButton
                  label={t("Drag {title} to reorder", { title: child.title })}
                  disabled={disabled}
                  draggable={!disabled}
                  onDragStart={(event) => {
                    event.stopPropagation();
                    event.dataTransfer.setData("application/x-mosaic-editor-subtask", child.id);
                    event.dataTransfer.effectAllowed = "move";
                    setDraggedSubtask(child.id);
                  }}
                  onDragEnd={() => {
                    setDraggedSubtask(null);
                    setSubtaskDrop(null);
                  }}
                >
                  <GripVertical size={14} />
                </IconButton>
              )}
              <Button
                className="task-editor-subtask-title"
                aria-label={child.title}
                title={child.status === "done" ? tc("subtask status", "Completed") : undefined}
                disabled={disabled || !onSelect}
                onClick={() => onSelect?.(child.id)}
              >
                {child.status === "done" && <Check size={14} aria-hidden="true" />}
                <span>{child.title}</span>
              </Button>
              {!readOnly && (
                <span className="task-editor-subtask-order">
                  <IconButton
                    label={t("Move {title} earlier", { title: child.title })}
                    disabled={disabled || index === 0}
                    onClick={() => orderSubtask(child, children[index - 1].id)}
                  >
                    <ArrowUp size={14} />
                  </IconButton>
                  <IconButton
                    label={t("Move {title} later", { title: child.title })}
                    disabled={disabled || index === children.length - 1}
                    onClick={() => orderSubtask(child, children[index + 2]?.id ?? null)}
                  >
                    <ArrowDown size={14} />
                  </IconButton>
                </span>
              )}
            </div>
            {renderSubtasks(child.id, child.title)}
          </li>
        ))}
      </ul>
    );
  };
  // Also archived or deleted with its epic, which leaves the task itself editable (with its parent, it is read-only).
  const onBoard = !readOnly && (lifecycles.get(task.id) ?? "active") === "active";
  const disabled = busy || decision;
  return (
    <DesignSystemScope
      as="aside"
      className="planner-editor task-editor planner-editor-design"
      aria-label={t("Edit {title}", { title: task.title })}
      aria-busy={disabled}
    >
      <header>
        <h2>{t("Task")}</h2>
        <IconButton
          ref={closeButton}
          label={t("Close task editor")}
          onClick={() =>
            void leave().then((ok) => {
              if (ok && live.current) onClose();
            })
          }
        >
          <X size={16} />
        </IconButton>
      </header>
      {conflict && (
        <Notice tone="warning">
          {t("This task changed elsewhere.")}{" "}
          <Button
            disabled={disabled}
            onClick={() =>
              // Reloading replaces unsaved edits: they are asked about first.
              void leave().then((ok) => {
                if (!ok || !live.current) return;
                // Unsaved fields equal to the other change ask nothing: they are its revision now.
                base.current = {
                  id: known.current.id,
                  revision: known.current.revision,
                  fields: fieldsOf(known.current),
                };
                setConflict(false);
                onReload();
              })
            }
          >
            {t("Reload")}
          </Button>
        </Notice>
      )}
      {error && <Notice tone="error">{error}</Notice>}
      {hiddenParent ? (
        <Notice>
          {hiddenParent.id === task.parent_id
            ? hiddenParent.trashed_at
              ? t("Its parent task “{title}” is deleted. Restore the parent task to edit this subtask.", {
                  title: hiddenParent.title,
                })
              : t("Its parent task “{title}” is archived. Restore the parent task to edit this subtask.", {
                  title: hiddenParent.title,
                })
            : hiddenParent.trashed_at
              ? t("“{title}”, a task it sits under, is deleted. Restore the parent task to edit this subtask.", {
                  title: hiddenParent.title,
                })
              : t("“{title}”, a task it sits under, is archived. Restore the parent task to edit this subtask.", {
                  title: hiddenParent.title,
                })}
        </Notice>
      ) : (
        readOnly && (
          <Notice>
            {task.trashed_at ? t("Deleted task. Restore it to edit.") : t("Archived task. Restore it to edit.")}
          </Notice>
        )
      )}
      <TextField
        ref={titleInput}
        label={t("Title")}
        value={title}
        disabled={disabled || readOnly}
        onChange={(event) => setTitle(event.target.value)}
      />
      <TextArea
        label={t("Description")}
        rows={5}
        value={description}
        disabled={disabled || readOnly}
        onChange={(event) => setDescription(event.target.value)}
      />
      <Select
        label={t("Status")}
        value={task.status}
        disabled={disabled || readOnly}
        onChange={(event) => void decide(() => status(event.target.value as PlannerTaskStatus))}
      >
        {PLANNER_STATUSES.map((item) => (
          <option key={item.id} value={item.id}>
            {t(item.title)}
          </option>
        ))}
      </Select>
      <Select
        label={t("Epic")}
        value={task.epic_id ?? ""}
        disabled={disabled || readOnly}
        onChange={(event) => void decide(() => moveEpic(event.target.value || null))}
      >
        <option value="">{t("Unassigned")}</option>
        {epics
          .filter((epic) => !epic.archived_at && !epic.trashed_at)
          .map((epic) => (
            <option value={epic.id} key={epic.id}>
              {epic.title}
            </option>
          ))}
      </Select>
      <div className="planner-editor-row">
        <TextField
          label={t("Due date")}
          type="date"
          value={due}
          disabled={disabled || readOnly}
          onChange={(event) => setDue(event.target.value)}
        />
        <TextField
          label={t("Estimate (minutes)")}
          type="number"
          min="0"
          value={estimate}
          disabled={disabled || readOnly}
          onChange={(event) => setEstimate(event.target.value)}
        />
      </div>
      <div className="mds-field task-editor-reminder">
        <span className="mds-label">{t("Reminder")}</span>
        <ReminderPicker
          variant="field"
          align="start"
          remindAt={latest.remind_at}
          title={task.title}
          disabled={disabled || readOnly}
          onChange={(value) => void decide(() => remind(value))}
        />
        {latest.remind_at && task.status === "done" && (
          <span className="mds-hint">{t("Done tasks don't remind you.")}</span>
        )}
      </div>
      {!task.parent_id && (
        <>
          <Select
            label={t("Repeat")}
            value={latest.recurrence_rule ?? ""}
            disabled={disabled || readOnly}
            onChange={(event) => void decide(() => repeat(event.target.value))}
          >
            {repeatChoices(due || isoDay(new Date()), latest.recurrence_rule ?? null).map((choice) => (
              <option key={choice.rule} value={choice.rule}>
                {choice.label}
              </option>
            ))}
          </Select>
          {latest.recurrence_rule && !readOnly && (
            <p className="mds-hint task-editor-repeat-hint">{t("Completing it creates the next task.")}</p>
          )}
        </>
      )}
      {(!readOnly || (task.blocked_by ?? []).length > 0) && (
        <section className="task-editor-dependencies" aria-label={t("Blocked by")}>
          <h3>{t("Blocked by")}</h3>
          {(task.blocked_by ?? []).length > 0 ? (
            <ul className="task-editor-chips">
              {(task.blocked_by ?? []).map((id) => {
                const blocker = tasks.find((item) => item.id === id),
                  name = blocker?.title ?? t("Archived or deleted task"),
                  blockerStatus = blocker ? statusTitle(blocker.status) : t("Archived or deleted");
                return (
                  <li key={id} className="task-editor-chip">
                    <span
                      className="task-editor-status-dot"
                      data-status={blocker?.status ?? "gone"}
                      title={blockerStatus}
                      aria-hidden="true"
                    />
                    <Button
                      className="task-editor-chip-title"
                      aria-label={`${name}, ${blockerStatus}`}
                      disabled={disabled || !blocker || !onSelect}
                      onClick={() => onSelect?.(id)}
                    >
                      {blocker ? taskPath(blocker, tasks) : name}
                    </Button>
                    {!readOnly && (
                      <IconButton
                        label={t("Stop waiting on {name}", { name })}
                        disabled={disabled}
                        onClick={() => removeBlocker(id)}
                      >
                        <X size={12} />
                      </IconButton>
                    )}
                  </li>
                );
              })}
            </ul>
          ) : (
            <p className="mds-hint">{t("Not waiting on another task.")}</p>
          )}
          {!readOnly && (
            <Button
              disabled={disabled}
              onClick={(event) => {
                event.currentTarget.focus();
                addBlocker();
              }}
            >
              {t("Add…")}
            </Button>
          )}
        </section>
      )}
      {tasksWaitingOn(task.id, tasks).length > 0 && (
        <section className="task-editor-dependencies" aria-label={tc("tasks that wait on this one", "Blocks")}>
          <h3>{tc("tasks that wait on this one", "Blocks")}</h3>
          <ul className="task-editor-chips">
            {tasksWaitingOn(task.id, tasks).map((item) => (
              <li key={item.id} className="task-editor-chip">
                <span className="task-editor-status-dot" data-status={item.status} aria-hidden="true" />
                <Button
                  className="task-editor-chip-title"
                  disabled={disabled || !onSelect}
                  onClick={() => onSelect?.(item.id)}
                >
                  {taskPath(item, tasks)}
                </Button>
              </li>
            ))}
          </ul>
        </section>
      )}
      {(hierarchy.get(task.id)?.length ?? 0) > 0 && (
        <section className="task-editor-subtasks" aria-label={t("Subtasks")}>
          <h3>{t("Subtasks")}</h3>
          {renderSubtasks(task.id, task.title)}
        </section>
      )}
      {!readOnly && (
        <div className="planner-editor-tools">
          <Button
            disabled={disabled}
            onClick={(event) => {
              event.currentTarget.focus();
              void decide(addSubtask);
            }}
          >
            {t("Add subtask")}
          </Button>
          {onBoard && (
            <Button
              ref={runButton}
              aria-haspopup="menu"
              disabled={disabled}
              onClick={(event) => {
                // Safari doesn't focus a clicked button, and the menu returns the focus to what had it.
                event.currentTarget.focus();
                showWorkflows(event.currentTarget);
              }}
            >
              {t("Run workflow")}
            </Button>
          )}
          {task.parent_id && (
            <Button disabled={disabled} onClick={() => void decide(promote)}>
              {t("Promote")}
            </Button>
          )}
          <Button disabled={disabled} onClick={() => void reorder(-1)}>
            {t("Move earlier")}
          </Button>
          <Button disabled={disabled} onClick={() => void reorder(1)}>
            {t("Move later")}
          </Button>
        </div>
      )}
      <p className="mds-hint">
        {t("Revision {revision}", { revision: task.revision })}
        {task.parent_id ? ` · ${t("Subtask")}` : ""}
      </p>
      <ActivityTimeline kind="task" id={task.id} revision={task.revision} designSystem />
      <footer>
        {hiddenParent ? (
          // Restoring the subtask alone would be refused: it would stay hidden under its parent.
          <Button
            disabled={disabled}
            onClick={() =>
              void run(() => api.restorePlannerTask(hiddenParent.id, hiddenParent.revision, generation), true)
            }
          >
            {t("Restore parent task")}
          </Button>
        ) : task.trashed_at ? (
          <Button
            disabled={disabled}
            onClick={() => void run(() => api.restorePlannerTask(task.id, task.revision, generation))}
          >
            {t("Restore")}
          </Button>
        ) : task.archived_at ? (
          <>
            <Button
              disabled={disabled}
              onClick={() => void run(() => api.restorePlannerTask(task.id, task.revision, generation))}
            >
              {t("Restore")}
            </Button>
            <Button variant="danger" disabled={disabled} onClick={() => void decide(trash)}>
              {t("Delete")}
            </Button>
          </>
        ) : (
          <>
            <Button
              disabled={disabled || listed !== false}
              title={listed ? t("This task is in your to-do list") : undefined}
              onClick={() => void decide(addToTodo)}
            >
              {listed ? t("In to-do list") : t("Add to to-do list")}
            </Button>
            <Button disabled={disabled} onClick={() => void decide(archive)}>
              {t("Archive")}
            </Button>
          </>
        )}
        <Button variant="secondary" disabled={disabled || !title.trim() || readOnly} onClick={() => void save()}>
          {busy ? t("Saving…") : t("Save changes")}
        </Button>
      </footer>
    </DesignSystemScope>
  );
}
