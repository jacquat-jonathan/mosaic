import { ArrowDown, ArrowUp, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type RefObject } from "react";
import { Button, Dialog, IconButton, Notice, TextField } from "../../design-system/components";
import { api, onPlannerChanged } from "../../ipc/api";
import { errorMessage, type PlannerEpic, type PlannerTask, type PlannerTodo } from "../../ipc/types";
import { useUi } from "../../state/ui";
import { useVault } from "../../state/vault";
import { DesignSystemScope } from "../DesignSystemScope";
import { PLANNER_STATUSES } from "./plannerModel";
import "./todoView.css";

const statusTitle = (task: PlannerTask) =>
  PLANNER_STATUSES.find((item) => item.id === task.status)?.title ?? task.status;

/** What a to-do shows: its own text, or its Board task's live title, epic and state. */
function describe(todo: PlannerTodo, tasks: Map<string, PlannerTask>, epics: Map<string, PlannerEpic>) {
  if (!todo.task_id) return { title: todo.title, detail: null, task: null };
  const task = tasks.get(todo.task_id);
  if (!task) return { title: "Task no longer available", detail: null, task: null };
  const epic = task.epic_id ? epics.get(task.epic_id) : undefined;
  const state = task.trashed_at
    ? "Deleted"
    : task.archived_at || epic?.archived_at || epic?.trashed_at
      ? "Archived"
      : statusTitle(task);
  return { title: task.title, detail: `${epic?.title ?? "Unassigned"} · ${state}`, task };
}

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
    [picking, setPicking] = useState(false);
  const pickReturn = useRef<HTMLButtonElement>(null),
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

  const taskById = useMemo(() => new Map(tasks.map((task) => [task.id, task])), [tasks]),
    epicById = useMemo(() => new Map(epics.map((epic) => [epic.id, epic])), [epics]);
  const open = todos.filter((todo) => !todo.completed_at),
    done = todos.filter((todo) => todo.completed_at);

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
    });
  };
  const rename = async (todo: PlannerTodo) => {
    const title = await useUi.getState().askText({ title: "Rename to-do", value: todo.title });
    if (!title?.trim() || title.trim() === todo.title) return;
    await change(() => api.updatePlannerTodo(todo.id, { expected_revision: todo.revision, title: title.trim() }));
  };
  const move = (todo: PlannerTodo, offset: -1 | 1) => {
    const index = open.findIndex((item) => item.id === todo.id),
      // Moving down means going before the item after next; past the last open item, before the
      // first done one, so open items stay ahead of done ones.
      before = offset === -1 ? open[index - 1]?.id : (open[index + 2]?.id ?? done[0]?.id ?? null);
    if (before === undefined) return;
    void change(() => api.movePlannerTodo(todo.id, todo.revision, before));
  };
  const listedTasks = new Set(todos.map((todo) => todo.task_id));

  const row = (todo: PlannerTodo, index: number, list: PlannerTodo[]) => {
    const shown = describe(todo, taskById, epicById),
      complete = !!todo.completed_at;
    return (
      <li key={todo.id} className="todo-row" data-done={complete || undefined}>
        <input
          type="checkbox"
          checked={complete}
          disabled={busy}
          aria-label={`Mark ${shown.title} ${complete ? "not done" : "done"}`}
          onChange={() =>
            void change(() => api.updatePlannerTodo(todo.id, { expected_revision: todo.revision, done: !complete }))
          }
        />
        <div className="todo-text">
          <span className="todo-title">{shown.title}</span>
          {shown.detail && <span className="todo-detail">Board task · {shown.detail}</span>}
        </div>
        <div className="todo-actions">
          {shown.task && (
            <Button onClick={() => useUi.getState().openView("board")} title="Open the Board">
              Show on Board
            </Button>
          )}
          {!todo.task_id && (
            <Button disabled={busy} onClick={() => void rename(todo)}>
              Rename
            </Button>
          )}
          {!complete && (
            <>
              <IconButton
                label={`Move ${shown.title} up`}
                disabled={busy || index === 0}
                onClick={() => move(todo, -1)}
              >
                <ArrowUp size={15} aria-hidden="true" />
              </IconButton>
              <IconButton
                label={`Move ${shown.title} down`}
                disabled={busy || index === list.length - 1}
                onClick={() => move(todo, 1)}
              >
                <ArrowDown size={15} aria-hidden="true" />
              </IconButton>
            </>
          )}
          <IconButton
            label={`Remove ${shown.title} from the to-do list`}
            disabled={busy}
            onClick={() => void change(() => api.deletePlannerTodo(todo.id, todo.revision))}
          >
            <X size={15} aria-hidden="true" />
          </IconButton>
        </div>
      </li>
    );
  };

  return (
    <div className="workspace-page todo-page">
      <DesignSystemScope as="main" className="todo-view" aria-label="To-do list" aria-busy={loading}>
        <header className="todo-header">
          <h1>To-do list</h1>
          <Button ref={pickReturn} variant="secondary" disabled={busy} onClick={() => setPicking(true)}>
            Add from Board…
          </Button>
        </header>
        <form className="todo-add" onSubmit={add}>
          <TextField
            label="New to-do"
            placeholder="Something to do…"
            value={draft}
            disabled={busy}
            onChange={(event) => setDraft(event.target.value)}
          />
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
          <p className="todo-empty">
            Nothing to do yet. Type a to-do above, or add tasks from the Board with Add from Board… or a column's
            Select… button.
          </p>
        ) : (
          <>
            <ul className="todo-list" aria-label="To do">
              {open.map(row)}
            </ul>
            {done.length > 0 && (
              <section className="todo-done" aria-label="Done">
                <header>
                  <h2>Done ({done.length})</h2>
                  <Button disabled={busy} onClick={() => void change(() => api.clearCompletedPlannerTodos())}>
                    Clear completed
                  </Button>
                </header>
                <ul className="todo-list">{done.map(row)}</ul>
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
