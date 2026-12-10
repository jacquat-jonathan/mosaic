import {
  ChevronRight,
  GripVertical,
  KanbanSquare,
  ListTodo,
  Pencil,
  Plus,
  SquareArrowOutUpRight,
  Trash2,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type FormEvent,
  type KeyboardEvent,
  type RefObject,
} from "react";
import { Button, Dialog, IconButton, Notice, TextField } from "../../design-system/components";
import { api, onPlannerChanged } from "../../ipc/api";
import { errorMessage, type PlannerEpic, type PlannerTask, type PlannerTodo } from "../../ipc/types";
import { openBoardTask } from "../../state/boardTask";
import { useUi } from "../../state/ui";
import { useVault } from "../../state/vault";
import { DesignSystemScope } from "../DesignSystemScope";
import { dayStamp } from "../../daily";
import { PLANNER_STATUSES } from "./plannerModel";
import { ReminderChip, ReminderPicker } from "./ReminderPicker";
import "./todoView.css";

const DRAG_TYPE = "application/x-mosaic-todo";
const statusTitle = (task: PlannerTask) =>
  PLANNER_STATUSES.find((item) => item.id === task.status)?.title ?? task.status;

interface Shown {
  title: string;
  task: PlannerTask | null;
  epic: PlannerEpic | null;
  /** The Board task's state: its status, or Archived / Deleted. */
  state: string | null;
  missing: boolean;
}

/** What a to-do shows: its own text, or its Board task's live title, epic and state. */
function describe(todo: PlannerTodo, tasks: Map<string, PlannerTask>, epics: Map<string, PlannerEpic>): Shown {
  if (!todo.task_id) return { title: todo.title, task: null, epic: null, state: null, missing: false };
  const task = tasks.get(todo.task_id);
  if (!task) return { title: "Task no longer available", task: null, epic: null, state: null, missing: true };
  const epic = (task.epic_id && epics.get(task.epic_id)) || null;
  const state = task.trashed_at
    ? "Deleted"
    : task.archived_at || epic?.archived_at || epic?.trashed_at
      ? "Archived"
      : statusTitle(task);
  return { title: task.title, task, epic, state, missing: false };
}

/** "Due today", "Due tomorrow", "Overdue · 9 Dec" or "Due 12 Dec". */
function dueLabel(date: string, now: Date) {
  const today = dayStamp(now),
    tomorrow = dayStamp(new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1));
  const day = new Date(`${date}T12:00:00`).toLocaleDateString([], { day: "numeric", month: "short" });
  if (date < today) return { text: `Overdue · ${day}`, tone: "late" };
  if (date === today) return { text: "Due today", tone: "soon" };
  if (date === tomorrow) return { text: "Due tomorrow", tone: "soon" };
  return { text: `Due ${day}`, tone: undefined };
}

const doneOpenKey = (root: string) => `mosaic:todo-done-open:${root}`;

/**
 * The to-do list: what to do next, in your own order. Free to-dos sit next to Board tasks; ticking
 * a task's to-do leaves the task as it is on the Board.
 */
export function TodoView() {
  const root = useVault((state) => state.vault?.root ?? "");
  const vault = useVault((state) => state.vault);
  const [todos, setTodos] = useState<PlannerTodo[]>([]),
    [tasks, setTasks] = useState<PlannerTask[]>([]),
    [epics, setEpics] = useState<PlannerEpic[]>([]),
    [loading, setLoading] = useState(true),
    [error, setError] = useState<string | null>(null),
    [draft, setDraft] = useState(""),
    [busy, setBusy] = useState(false),
    [picking, setPicking] = useState(false),
    [dragged, setDragged] = useState<string | null>(null),
    [drop, setDrop] = useState<{ id: string; after: boolean } | null>(null),
    [doneOpen, setDoneOpen] = useState(() => localStorage.getItem(doneOpenKey(root)) !== "false"),
    [now, setNow] = useState(() => new Date());
  const pickReturn = useRef<HTMLButtonElement>(null),
    addInput = useRef<HTMLInputElement>(null),
    listRef = useRef<HTMLUListElement>(null),
    loadVersion = useRef(0);
  const isCurrent = useCallback(() => vault === useVault.getState().vault, [vault]);
  const load = useCallback(async () => {
    if (!root || !isCurrent()) return;
    const version = ++loadVersion.current;
    try {
      const [nextTodos, nextTasks, nextEpics] = await Promise.all([
        api.plannerTodos(),
        api.plannerTasks(true, true),
        api.plannerEpics(true, true),
      ]);
      if (!isCurrent() || version !== loadVersion.current) return;
      setTodos(nextTodos);
      setTasks(nextTasks);
      setEpics(nextEpics);
      setNow(new Date());
      setError(null);
    } catch (reason) {
      if (isCurrent() && version === loadVersion.current) setError(errorMessage(reason));
    } finally {
      if (isCurrent() && version === loadVersion.current) setLoading(false);
    }
  }, [root, isCurrent]);
  useEffect(() => {
    void load();
  }, [load]);
  useEffect(() => {
    let off: (() => void) | undefined;
    let live = true;
    void onPlannerChanged((change) => {
      if (change.root === root) void load();
    }).then((unsubscribe) => {
      if (live) off = unsubscribe;
      else unsubscribe();
    });
    return () => {
      live = false;
      off?.();
    };
  }, [root, load]);
  // Reminder chips turn "due" with the clock.
  useEffect(() => {
    const timer = setInterval(() => setNow(new Date()), 60_000);
    return () => clearInterval(timer);
  }, []);

  const taskById = useMemo(() => new Map(tasks.map((task) => [task.id, task])), [tasks]),
    epicById = useMemo(() => new Map(epics.map((epic) => [epic.id, epic])), [epics]);
  const open = todos.filter((todo) => !todo.completed_at),
    done = todos.filter((todo) => todo.completed_at);
  const reminders = open.filter((todo) => todo.remind_at).length;

  /** Runs one change and reloads; a failure is shown and the list reloaded to its real state. */
  const change = async (action: () => Promise<unknown>) => {
    if (busy || !isCurrent()) return;
    setBusy(true);
    setError(null);
    try {
      await action();
      await load();
    } catch (reason) {
      const message = errorMessage(reason);
      await load();
      if (isCurrent()) setError(message);
    } finally {
      setBusy(false);
    }
  };
  const add = (event: FormEvent) => {
    event.preventDefault();
    const title = draft.trim();
    if (!title) return;
    void change(async () => {
      await api.createPlannerTodo({ title, task_id: null });
      setDraft("");
    }).then(() => addInput.current?.focus());
  };
  const rename = async (todo: PlannerTodo) => {
    const title = await useUi.getState().askText({ title: "Rename to-do", value: todo.title });
    if (!title?.trim() || title.trim() === todo.title) return;
    await change(() => api.updatePlannerTodo(todo.id, { expected_revision: todo.revision, title: title.trim() }));
  };
  /** Puts an open to-do before `before` (an id, or null for the end of the open ones). */
  const place = (todo: PlannerTodo, before: string | null) => {
    if (before === null) {
      // Past the last open item means right after it in the stored order: a ticked item keeps its
      // place, so it can sit anywhere, including before the last open one.
      const others = todos.filter((item) => item.id !== todo.id),
        last = open.filter((item) => item.id !== todo.id).at(-1);
      before = last ? (others[others.indexOf(last) + 1]?.id ?? null) : null;
    }
    return change(() => api.movePlannerTodo(todo.id, todo.revision, before));
  };
  const move = (todo: PlannerTodo, offset: -1 | 1) => {
    const index = open.findIndex((item) => item.id === todo.id);
    if (index < 0 || (offset === -1 && index === 0) || (offset === 1 && index === open.length - 1)) return;
    // Moving down means going before the item after next.
    const before = offset === -1 ? open[index - 1].id : (open[index + 2]?.id ?? null);
    void place(todo, before).then(() =>
      listRef.current?.querySelector<HTMLElement>(`[data-todo-id="${CSS.escape(todo.id)}"] .todo-handle`)?.focus(),
    );
  };
  const listedTasks = new Set(todos.map((todo) => todo.task_id));
  const setReminder = (todo: PlannerTodo, value: string | null) =>
    change(() => api.setPlannerTodoReminder(todo.id, todo.revision, value));

  const dragOver = (event: DragEvent<HTMLLIElement>, todo: PlannerTodo) => {
    if (!dragged || !event.dataTransfer.types.includes(DRAG_TYPE)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    const rect = event.currentTarget.getBoundingClientRect();
    const after = event.clientY >= rect.top + rect.height / 2;
    if (drop?.id !== todo.id || drop.after !== after) setDrop({ id: todo.id, after });
  };
  const dropOn = (event: DragEvent<HTMLLIElement>, todo: PlannerTodo) => {
    event.preventDefault();
    const source = open.find((item) => item.id === dragged);
    const target = drop;
    setDragged(null);
    setDrop(null);
    if (!source || !target || source.id === todo.id) return;
    const index = open.findIndex((item) => item.id === todo.id);
    const before = target.after ? (open[index + 1]?.id ?? null) : todo.id;
    if (before === source.id) return;
    void place(source, before);
  };

  const row = (todo: PlannerTodo) => {
    const shown = describe(todo, taskById, epicById),
      complete = !!todo.completed_at,
      due = shown.task?.due_date && !complete ? dueLabel(shown.task.due_date, now) : null;
    const rowKeys = (event: KeyboardEvent<HTMLElement>) => {
      if (complete || !(event.altKey || event.currentTarget.classList.contains("todo-handle"))) return;
      if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
      event.preventDefault();
      event.stopPropagation();
      move(todo, event.key === "ArrowUp" ? -1 : 1);
    };
    return (
      <li
        key={todo.id}
        className="todo-row"
        data-todo-id={todo.id}
        data-done={complete || undefined}
        data-dragging={dragged === todo.id || undefined}
        data-drop={drop?.id === todo.id ? (drop.after ? "after" : "before") : undefined}
        onKeyDown={rowKeys}
        onDragOver={complete ? undefined : (event) => dragOver(event, todo)}
        onDragLeave={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null) && drop?.id === todo.id) setDrop(null);
        }}
        onDrop={complete ? undefined : (event) => dropOn(event, todo)}
      >
        {complete ? (
          <span className="todo-handle-space" aria-hidden="true" />
        ) : (
          <button
            type="button"
            className="todo-handle"
            aria-label={`Reorder ${shown.title}`}
            aria-description="Drag, or press the Up and Down arrow keys, to move it in the list."
            title="Drag to reorder (or Alt+↑ / Alt+↓)"
            draggable
            onKeyDown={rowKeys}
            onDragStart={(event) => {
              event.dataTransfer.setData(DRAG_TYPE, todo.id);
              event.dataTransfer.effectAllowed = "move";
              const rowElement = event.currentTarget.closest("li");
              if (rowElement) event.dataTransfer.setDragImage(rowElement, 24, 20);
              setDragged(todo.id);
            }}
            onDragEnd={() => {
              setDragged(null);
              setDrop(null);
            }}
          >
            <GripVertical size={16} aria-hidden="true" />
          </button>
        )}
        <input
          type="checkbox"
          className="todo-check"
          checked={complete}
          aria-label={`Mark ${shown.title} ${complete ? "not done" : "done"}`}
          onChange={() =>
            void change(() => api.updatePlannerTodo(todo.id, { expected_revision: todo.revision, done: !complete }))
          }
        />
        <div className="todo-main">
          <span
            className="todo-title"
            data-missing={shown.missing || undefined}
            onDoubleClick={!todo.task_id && !complete ? () => void rename(todo) : undefined}
          >
            {shown.title}
          </span>
          {(shown.task || todo.remind_at) && (
            <span className="todo-meta">
              {shown.task && (
                <>
                  <span className="todo-chip todo-chip--epic" title="Board task">
                    <KanbanSquare size={12} aria-hidden="true" />
                    <span
                      className="todo-epic-dot"
                      style={{ background: shown.epic?.color ?? "var(--mds-text-faint)" }}
                      aria-hidden="true"
                    />
                    {shown.epic?.title ?? "Unassigned"}
                  </span>
                  <span
                    className="todo-chip todo-chip--status"
                    data-status={shown.task.status}
                    data-state={shown.state}
                  >
                    {shown.state}
                  </span>
                  {due && (
                    <span className="todo-chip todo-chip--due" data-tone={due.tone}>
                      {due.text}
                    </span>
                  )}
                </>
              )}
              {!complete && <ReminderChip remindAt={todo.remind_at} now={now} />}
            </span>
          )}
        </div>
        <div className="todo-actions">
          {!complete && (
            <ReminderPicker
              remindAt={todo.remind_at}
              title={shown.title}
              disabled={busy}
              onChange={(value) => setReminder(todo, value)}
            />
          )}
          {shown.task && (
            <IconButton label={`Open ${shown.title} on the Board`} onClick={() => openBoardTask(shown.task!.id)}>
              <SquareArrowOutUpRight size={15} aria-hidden="true" />
            </IconButton>
          )}
          {!todo.task_id && (
            <IconButton label={`Rename ${shown.title}`} disabled={busy} onClick={() => void rename(todo)}>
              <Pencil size={15} aria-hidden="true" />
            </IconButton>
          )}
          <IconButton
            label={`Remove ${shown.title} from the to-do list`}
            className="todo-remove"
            disabled={busy}
            onClick={() => void change(() => api.deletePlannerTodo(todo.id, todo.revision))}
          >
            <Trash2 size={15} aria-hidden="true" />
          </IconButton>
        </div>
      </li>
    );
  };

  const toggleDone = () => {
    const next = !doneOpen;
    setDoneOpen(next);
    try {
      localStorage.setItem(doneOpenKey(root), String(next));
    } catch {
      /* Only for this session. */
    }
  };
  const counts = [
    `${open.length} to do`,
    ...(done.length ? [`${done.length} done`] : []),
    ...(reminders ? [`${reminders} reminder${reminders === 1 ? "" : "s"}`] : []),
  ].join(" · ");

  return (
    <div className="workspace-page todo-page">
      <DesignSystemScope as="main" className="todo-view" aria-label="To-do list" aria-busy={loading || busy}>
        <header className="todo-header">
          <div>
            <h1>To-do list</h1>
            {!loading && <p className="todo-counts">{todos.length ? counts : "Your next steps, in your order"}</p>}
          </div>
        </header>
        <form className="todo-add" onSubmit={add}>
          <Plus size={18} aria-hidden="true" className="todo-add-icon" />
          <input
            ref={addInput}
            className="todo-add-input"
            aria-label="New to-do"
            placeholder="Add a to-do and press Enter"
            value={draft}
            disabled={busy}
            onChange={(event) => setDraft(event.target.value)}
          />
          <Button ref={pickReturn} disabled={busy} onClick={() => setPicking(true)} title="Add tasks from the Board">
            <KanbanSquare size={15} aria-hidden="true" /> Add from Board…
          </Button>
          <Button type="submit" variant="primary" disabled={busy || !draft.trim()}>
            Add
          </Button>
        </form>
        {error && (
          <Notice tone="error">
            {error}
            <Button variant="secondary" onClick={() => void load()}>
              Retry
            </Button>
          </Notice>
        )}
        {loading && !todos.length ? (
          <p className="mds-hint" role="status">
            Loading to-do list…
          </p>
        ) : !todos.length ? (
          <div className="todo-empty">
            <span className="todo-empty-icon" aria-hidden="true">
              <ListTodo size={26} />
            </span>
            <h2>Nothing to do yet</h2>
            <p>
              Type a to-do above and press Enter, or bring in tasks from the Board with Add from Board… or a column's
              Select… button.
            </p>
          </div>
        ) : (
          <>
            <section className="todo-section" aria-labelledby="todo-open-heading">
              <h2 id="todo-open-heading" className="todo-section-title">
                To do <span className="todo-count">{open.length}</span>
              </h2>
              {open.length ? (
                <ul className="todo-list" aria-label="To do" ref={listRef}>
                  {open.map(row)}
                </ul>
              ) : (
                <p className="todo-all-done">Everything is done. Nice work.</p>
              )}
            </section>
            {done.length > 0 && (
              <section className="todo-section todo-done" aria-label="Done">
                <header>
                  <h2 className="todo-section-title">
                    <button
                      type="button"
                      className="todo-done-toggle"
                      aria-expanded={doneOpen}
                      aria-controls="todo-done-list"
                      onClick={toggleDone}
                    >
                      <ChevronRight size={16} aria-hidden="true" data-open={doneOpen || undefined} />
                      Done <span className="todo-count">{done.length}</span>
                    </button>
                  </h2>
                  <Button disabled={busy} onClick={() => void change(() => api.clearCompletedPlannerTodos())}>
                    Clear completed
                  </Button>
                </header>
                {doneOpen && (
                  <ul className="todo-list" id="todo-done-list">
                    {done.map(row)}
                  </ul>
                )}
              </section>
            )}
          </>
        )}
      </DesignSystemScope>
      {picking && (
        <BoardTaskPicker
          tasks={tasks.filter(
            (task) =>
              !task.archived_at &&
              !task.trashed_at &&
              task.status !== "done" &&
              !listedTasks.has(task.id) &&
              !(task.epic_id && (epicById.get(task.epic_id)?.archived_at || epicById.get(task.epic_id)?.trashed_at)),
          )}
          epics={epicById}
          returnFocusRef={pickReturn}
          onClose={() => setPicking(false)}
          onAdd={(picked) =>
            change(async () => {
              for (const task of picked) await api.createPlannerTodo({ title: "", task_id: task.id });
            })
          }
        />
      )}
    </div>
  );
}

/** Pick open Board tasks to add to the to-do list. */
function BoardTaskPicker({
  tasks,
  epics,
  onAdd,
  onClose,
  returnFocusRef,
}: {
  tasks: PlannerTask[];
  epics: Map<string, PlannerEpic>;
  onAdd(tasks: PlannerTask[]): Promise<void>;
  onClose(): void;
  returnFocusRef: RefObject<HTMLElement | null>;
}) {
  const [search, setSearch] = useState(""),
    [picked, setPicked] = useState(new Set<string>()),
    [busy, setBusy] = useState(false);
  const needle = search.trim().toLowerCase(),
    shown = tasks.filter((task) => !needle || task.title.toLowerCase().includes(needle)),
    chosen = tasks.filter((task) => picked.has(task.id));
  const add = async () => {
    setBusy(true);
    try {
      await onAdd(chosen);
    } finally {
      setBusy(false);
      onClose();
    }
  };
  return (
    <DesignSystemScope className="todo-picker-scope">
      <Dialog
        open
        title="Add Board tasks to your to-do list"
        description="Open tasks that aren't in the list yet."
        onClose={onClose}
        dismissible={!busy}
        returnFocusRef={returnFocusRef}
        actions={
          <>
            <Button variant="secondary" disabled={busy} onClick={onClose}>
              Cancel
            </Button>
            <Button variant="primary" disabled={busy || !chosen.length} onClick={() => void add()}>
              Add {chosen.length} task{chosen.length === 1 ? "" : "s"}
            </Button>
          </>
        }
      >
        <TextField
          label="Search tasks"
          type="search"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
        />
        {shown.length ? (
          <ul className="todo-picker-list">
            {shown.map((task) => (
              <li key={task.id}>
                <label>
                  <input
                    type="checkbox"
                    checked={picked.has(task.id)}
                    disabled={busy}
                    onChange={(event) =>
                      setPicked((current) => {
                        const next = new Set(current);
                        if (event.target.checked) next.add(task.id);
                        else next.delete(task.id);
                        return next;
                      })
                    }
                  />
                  <span>{task.title}</span>
                  <span className="todo-detail">
                    {(task.epic_id && epics.get(task.epic_id)?.title) || "Unassigned"} · {statusTitle(task)}
                  </span>
                </label>
              </li>
            ))}
          </ul>
        ) : (
          <p className="mds-hint">{tasks.length ? "No task matches." : "Every open Board task is already listed."}</p>
        )}
      </Dialog>
    </DesignSystemScope>
  );
}
