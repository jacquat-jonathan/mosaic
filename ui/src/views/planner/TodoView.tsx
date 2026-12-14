import {
  ChevronRight,
  FolderPlus,
  GripVertical,
  KanbanSquare,
  ListTodo,
  Pencil,
  Plus,
  Search,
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
import { Button, Dialog, IconButton, Notice } from "../../design-system/components";
import { api } from "../../ipc/api";
import { onPlannerReload } from "../../state/plannerChanges";
import {
  errorMessage,
  type PlannerEpic,
  type PlannerTask,
  type PlannerTaskStatus,
  type PlannerTodo,
  type PlannerTodoSection,
} from "../../ipc/types";
import { openBoardTask } from "../../state/boardTask";
import { useUi } from "../../state/ui";
import { useVault } from "../../state/vault";
import { DesignSystemScope } from "../DesignSystemScope";
import { dayStamp } from "../../daily";
import { PLANNER_STATUSES, taskLifecycles, type PlannerLifecycle } from "./plannerModel";
import { ReminderChip, ReminderPicker } from "./ReminderPicker";
import "./todoView.css";
import { vaultStorageKey } from "../../state/vaultStorage";

const DRAG_TYPE = "application/x-mosaic-todo";
const SECTION_DRAG_TYPE = "application/x-mosaic-todo-section";
const UNSECTIONED_KEY = "__none__";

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

/**
 * What a to-do shows: its own text, or its Board task's live title, epic and state. The state
 * follows the task's lifecycle, so a task under an archived or deleted parent task (at any depth)
 * or epic reads as Archived or Deleted, as it does on the Board.
 */
function describe(
  todo: PlannerTodo,
  tasks: Map<string, PlannerTask>,
  epics: Map<string, PlannerEpic>,
  lifecycles: Map<string, PlannerLifecycle>,
): Shown {
  if (!todo.task_id) return { title: todo.title, task: null, epic: null, state: null, missing: false };
  const task = tasks.get(todo.task_id);
  if (!task) return { title: "Task no longer available", task: null, epic: null, state: null, missing: true };
  const epic = (task.epic_id && epics.get(task.epic_id)) || null;
  const lifecycle = lifecycles.get(task.id) ?? "active";
  const state = lifecycle === "trash" ? "Deleted" : lifecycle === "archived" ? "Archived" : statusTitle(task);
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

const doneOpenKey = (root: string) => vaultStorageKey("todo-done-open", root);
const collapsedSectionsKey = (root: string) => vaultStorageKey("todo-sections-collapsed", root);

function readCollapsed(root: string): Set<string> {
  try {
    const raw = localStorage.getItem(collapsedSectionsKey(root));
    const parsed = raw ? JSON.parse(raw) : [];
    return new Set(Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string") : []);
  } catch {
    return new Set();
  }
}

/**
 * The to-do list: what to do next, in your own order and optional custom sections. Free to-dos sit
 * next to Board tasks; ticking a task's to-do leaves the task as it is on the Board.
 */
export function TodoView() {
  const root = useVault((state) => state.vault?.root ?? "");
  const vault = useVault((state) => state.vault);
  const [todos, setTodos] = useState<PlannerTodo[]>([]),
    [sections, setSections] = useState<PlannerTodoSection[]>([]),
    [tasks, setTasks] = useState<PlannerTask[]>([]),
    [epics, setEpics] = useState<PlannerEpic[]>([]),
    [loading, setLoading] = useState(true),
    [error, setError] = useState<string | null>(null),
    [draft, setDraft] = useState(""),
    [draftSection, setDraftSection] = useState<string | null>(null),
    [creatingSection, setCreatingSection] = useState(false),
    [newSectionTitle, setNewSectionTitle] = useState(""),
    [inlineSection, setInlineSection] = useState<string | null>(null),
    [inlineDraft, setInlineDraft] = useState(""),
    [busy, setBusy] = useState(false),
    [picking, setPicking] = useState<{ sectionId: string | null } | null>(null),
    [dragged, setDragged] = useState<string | null>(null),
    [drop, setDrop] = useState<{ id: string; after: boolean } | null>(null),
    [dropSection, setDropSection] = useState<string | null | undefined>(undefined),
    [draggedSection, setDraggedSection] = useState<string | null>(null),
    [sectionDrop, setSectionDrop] = useState<{ id: string; after: boolean } | null>(null),
    [collapsed, setCollapsed] = useState<Set<string>>(() => readCollapsed(root)),
    [doneOpen, setDoneOpen] = useState(() => localStorage.getItem(doneOpenKey(root)) !== "false"),
    [now, setNow] = useState(() => new Date());
  const pickReturn = useRef<HTMLButtonElement>(null),
    addInput = useRef<HTMLInputElement>(null),
    newSectionInput = useRef<HTMLInputElement>(null),
    inlineInput = useRef<HTMLInputElement>(null),
    viewRef = useRef<HTMLDivElement>(null),
    loadVersion = useRef(0);

  const isCurrent = useCallback(() => vault === useVault.getState().vault, [vault]);
  const load = useCallback(async () => {
    if (!root || !isCurrent()) return;
    const version = ++loadVersion.current;
    try {
      const [nextTodos, nextSections, nextTasks, nextEpics] = await Promise.all([
        api.plannerTodos(),
        api.plannerTodoSections(),
        api.plannerTasks(true, true),
        api.plannerEpics(true, true),
      ]);
      if (!isCurrent() || version !== loadVersion.current) return;
      setTodos(nextTodos);
      setSections(nextSections);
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
    setCollapsed(readCollapsed(root));
  }, [root]);
  useEffect(() => {
    if (draftSection && !sections.some((section) => section.id === draftSection)) setDraftSection(null);
  }, [sections, draftSection]);
  useEffect(() => {
    if (creatingSection) newSectionInput.current?.focus();
  }, [creatingSection]);
  useEffect(() => {
    if (inlineSection !== null) inlineInput.current?.focus();
  }, [inlineSection]);

  // Changes made elsewhere: one reload per burst, shared with the other planner views.
  useEffect(() => {
    const subscription = onPlannerReload(root, () => void load());
    return () => subscription.stop();
  }, [root, load]);
  // Reminder chips turn "due" with the clock.
  useEffect(() => {
    const timer = setInterval(() => setNow(new Date()), 60_000);
    return () => clearInterval(timer);
  }, []);

  const taskById = useMemo(() => new Map(tasks.map((task) => [task.id, task])), [tasks]),
    epicById = useMemo(() => new Map(epics.map((epic) => [epic.id, epic])), [epics]),
    sectionById = useMemo(() => new Map(sections.map((section) => [section.id, section])), [sections]),
    // A task archived or trashed itself, or through its epic or any parent task, as the core hides it.
    lifecycles = useMemo(() => taskLifecycles(tasks, epics), [tasks, epics]);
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
      await api.createPlannerTodo({ title, task_id: null, section_id: draftSection });
      setDraft("");
    }).then(() => addInput.current?.focus());
  };

  const addInSection = (event: FormEvent, sectionId: string | null) => {
    event.preventDefault();
    const title = inlineDraft.trim();
    if (!title) return;
    void change(async () => {
      await api.createPlannerTodo({ title, task_id: null, section_id: sectionId });
      setInlineDraft("");
      setInlineSection(null);
    });
  };

  const createSection = (event: FormEvent) => {
    event.preventDefault();
    const title = newSectionTitle.trim();
    if (!title) return;
    void change(async () => {
      await api.createPlannerTodoSection(title);
      setNewSectionTitle("");
      setCreatingSection(false);
    });
  };

  const renameSection = async (section: PlannerTodoSection) => {
    const title = await useUi.getState().askText({ title: "Rename section", value: section.title });
    if (!title?.trim() || title.trim() === section.title) return;
    await change(() => api.updatePlannerTodoSection(section.id, section.revision, title.trim()));
  };

  const deleteSection = (section: PlannerTodoSection) =>
    change(() => api.deletePlannerTodoSection(section.id, section.revision));

  const rename = async (todo: PlannerTodo) => {
    const title = await useUi.getState().askText({ title: "Rename to-do", value: todo.title });
    if (!title?.trim() || title.trim() === todo.title) return;
    await change(() => api.updatePlannerTodo(todo.id, { expected_revision: todo.revision, title: title.trim() }));
  };

  /** Puts an open to-do in `sectionId` before `before` (an id, or null for the end of that section). */
  const place = (todo: PlannerTodo, before: string | null, sectionId: string | null) => {
    if (before === null) {
      // Past the last open item in the destination section means right after it in the stored order:
      // a ticked item keeps its place, so it can sit anywhere, including before the last open one.
      const others = todos.filter((item) => item.id !== todo.id),
        last = open.filter((item) => item.id !== todo.id && (item.section_id ?? null) === sectionId).at(-1);
      before = last ? (others[others.indexOf(last) + 1]?.id ?? null) : null;
    }
    return change(() => api.movePlannerTodo(todo.id, todo.revision, before, sectionId));
  };

  const move = (todo: PlannerTodo, offset: -1 | 1) => {
    const sectionId = todo.section_id ?? null;
    const sectionOpen = open.filter((item) => (item.section_id ?? null) === sectionId);
    const index = sectionOpen.findIndex((item) => item.id === todo.id);
    if (index < 0 || (offset === -1 && index === 0) || (offset === 1 && index === sectionOpen.length - 1)) return;
    const before = offset === -1 ? sectionOpen[index - 1].id : (sectionOpen[index + 2]?.id ?? null);
    void place(todo, before, sectionId).then(() =>
      viewRef.current?.querySelector<HTMLElement>(`[data-todo-id="${CSS.escape(todo.id)}"] .todo-handle`)?.focus(),
    );
  };

  const moveSectionBy = (section: PlannerTodoSection, offset: -1 | 1) => {
    const index = sections.findIndex((item) => item.id === section.id);
    if (index < 0 || (offset === -1 && index === 0) || (offset === 1 && index === sections.length - 1)) return;
    const before = offset === -1 ? sections[index - 1].id : (sections[index + 2]?.id ?? null);
    void change(() => api.movePlannerTodoSection(section.id, section.revision, before)).then(() =>
      viewRef.current
        ?.querySelector<HTMLElement>(`[data-section-id="${CSS.escape(section.id)}"] .todo-section-handle`)
        ?.focus(),
    );
  };

  const listedTasks = new Set(todos.map((todo) => todo.task_id));
  const setReminder = (todo: PlannerTodo, value: string | null) =>
    change(() => api.setPlannerTodoReminder(todo.id, todo.revision, value));

  const toggleSectionCollapsed = (key: string) => {
    setCollapsed((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      try {
        localStorage.setItem(collapsedSectionsKey(root), JSON.stringify([...next]));
      } catch {
        /* Only for this session. */
      }
      return next;
    });
  };

  const clearDrag = () => {
    setDragged(null);
    setDrop(null);
    setDropSection(undefined);
    setDraggedSection(null);
    setSectionDrop(null);
  };

  const startTodoDrag = (event: DragEvent<HTMLElement>, todo: PlannerTodo) => {
    event.stopPropagation();
    event.dataTransfer.setData(DRAG_TYPE, todo.id);
    event.dataTransfer.effectAllowed = "move";
    const rowElement = event.currentTarget.closest("li");
    if (rowElement && event.dataTransfer.setDragImage) event.dataTransfer.setDragImage(rowElement, 24, 20);
    setDragged(todo.id);
  };

  const dragOverTodo = (event: DragEvent<HTMLLIElement>, todo: PlannerTodo) => {
    if (!dragged || !event.dataTransfer.types.includes(DRAG_TYPE)) return;
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = "move";
    const rect = event.currentTarget.getBoundingClientRect();
    const after = rect.height > 0 && event.clientY >= rect.top + rect.height / 2;
    if (dropSection !== undefined) setDropSection(undefined);
    if (drop?.id !== todo.id || drop.after !== after) setDrop({ id: todo.id, after });
  };

  const dropOnTodo = (event: DragEvent<HTMLLIElement>, todo: PlannerTodo) => {
    if (!dragged && !event.dataTransfer.types.includes(DRAG_TYPE)) return;
    event.preventDefault();
    event.stopPropagation();
    const draggedId = dragged || event.dataTransfer.getData(DRAG_TYPE);
    const source = open.find((item) => item.id === draggedId);
    const target = drop;
    clearDrag();
    if (!source || source.id === todo.id) return;
    const targetSectionId = todo.section_id ?? null;
    const sectionOpen = open.filter((item) => (item.section_id ?? null) === targetSectionId);
    const index = sectionOpen.findIndex((item) => item.id === todo.id);
    const after = target?.id === todo.id ? target.after : false;
    const before = after ? (sectionOpen[index + 1]?.id ?? null) : todo.id;
    if (before === source.id && (source.section_id ?? null) === targetSectionId) return;
    void place(source, before, targetSectionId);
  };

  const dragOverSectionTarget = (event: DragEvent<HTMLElement>, sectionId: string | null) => {
    if (dragged && event.dataTransfer.types.includes(DRAG_TYPE)) {
      event.preventDefault();
      event.stopPropagation();
      event.dataTransfer.dropEffect = "move";
      if (drop !== null) setDrop(null);
      if (dropSection !== sectionId) setDropSection(sectionId);
      return;
    }
    if (
      draggedSection &&
      sectionId &&
      draggedSection !== sectionId &&
      event.dataTransfer.types.includes(SECTION_DRAG_TYPE)
    ) {
      event.preventDefault();
      event.stopPropagation();
      event.dataTransfer.dropEffect = "move";
      const rect = event.currentTarget.getBoundingClientRect();
      const after = rect.height > 0 && event.clientY >= rect.top + rect.height / 2;
      if (sectionDrop?.id !== sectionId || sectionDrop.after !== after) setSectionDrop({ id: sectionId, after });
    }
  };

  const dropOnSectionTarget = (event: DragEvent<HTMLElement>, sectionId: string | null) => {
    if (dragged || event.dataTransfer.types.includes(DRAG_TYPE)) {
      event.preventDefault();
      event.stopPropagation();
      const draggedId = dragged || event.dataTransfer.getData(DRAG_TYPE);
      const source = open.find((item) => item.id === draggedId);
      clearDrag();
      if (!source) return;
      void place(source, null, sectionId);
      return;
    }
    if (sectionId && (draggedSection || event.dataTransfer.types.includes(SECTION_DRAG_TYPE))) {
      event.preventDefault();
      event.stopPropagation();
      const sourceId = draggedSection || event.dataTransfer.getData(SECTION_DRAG_TYPE);
      const source = sections.find((item) => item.id === sourceId);
      const target = sectionDrop;
      clearDrag();
      if (!source || source.id === sectionId) return;
      const index = sections.findIndex((item) => item.id === sectionId);
      const after = target?.id === sectionId ? target.after : false;
      const before = after ? (sections[index + 1]?.id ?? null) : sectionId;
      if (before === source.id) return;
      void change(() => api.movePlannerTodoSection(source.id, source.revision, before));
    }
  };

  const row = (todo: PlannerTodo) => {
    const shown = describe(todo, taskById, epicById, lifecycles),
      complete = !!todo.completed_at,
      due = shown.task?.due_date && !complete ? dueLabel(shown.task.due_date, now) : null,
      todoSection = todo.section_id ? sectionById.get(todo.section_id) : null;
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
        draggable={!complete}
        onKeyDown={rowKeys}
        onDragStart={complete ? undefined : (event) => startTodoDrag(event, todo)}
        onDragEnd={complete ? undefined : clearDrag}
        onDragOver={complete ? undefined : (event) => dragOverTodo(event, todo)}
        onDragLeave={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null) && drop?.id === todo.id) setDrop(null);
        }}
        onDrop={complete ? undefined : (event) => dropOnTodo(event, todo)}
      >
        {complete ? (
          <span className="todo-handle-space" aria-hidden="true" />
        ) : (
          <button
            type="button"
            className="todo-handle"
            aria-label={`Reorder ${shown.title}`}
            aria-description="Drag anywhere on the row, or press the Up and Down arrow keys, to move it."
            title="Drag to reorder or move between sections (or Alt+↑ / Alt+↓)"
            draggable
            onKeyDown={rowKeys}
            onDragStart={(event) => startTodoDrag(event, todo)}
            onDragEnd={clearDrag}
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
          {(shown.task || todo.remind_at || (complete && todoSection)) && (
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
              {complete && todoSection && <span className="todo-chip">{todoSection.title}</span>}
            </span>
          )}
        </div>
        <div className="todo-actions">
          {!complete && sections.length > 0 && (
            <select
              className="todo-move-select"
              aria-label={`Move ${shown.title} to section`}
              value={todo.section_id ?? UNSECTIONED_KEY}
              disabled={busy}
              onChange={(event) => {
                const nextSection = event.target.value === UNSECTIONED_KEY ? null : event.target.value;
                if (nextSection !== (todo.section_id ?? null)) void place(todo, null, nextSection);
              }}
            >
              <option value={UNSECTIONED_KEY}>To do</option>
              {sections.map((section) => (
                <option key={section.id} value={section.id}>
                  {section.title}
                </option>
              ))}
            </select>
          )}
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

  const renderSectionGroup = (section: PlannerTodoSection | null) => {
    const sectionId = section?.id ?? null;
    const key = sectionId ?? UNSECTIONED_KEY;
    const title = section?.title ?? "To do";
    const items = open.filter((todo) => (todo.section_id ?? null) === sectionId);
    const isCollapsed = collapsed.has(key);
    const isDropTarget = dropSection === sectionId;
    const isSectionDragging = !!section && draggedSection === section.id;
    const headingId = `todo-section-heading-${key}`;
    const listId = `todo-section-list-${key}`;

    return (
      <section
        key={key}
        className="todo-section"
        aria-labelledby={headingId}
        data-section-id={sectionId ?? undefined}
        data-section-dragging={isSectionDragging || undefined}
        data-section-drop={
          section && sectionDrop?.id === section.id ? (sectionDrop.after ? "after" : "before") : undefined
        }
        onDragOver={(event) => dragOverSectionTarget(event, sectionId)}
        onDragLeave={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
            if (dropSection === sectionId) setDropSection(undefined);
            if (section && sectionDrop?.id === section.id) setSectionDrop(null);
          }
        }}
        onDrop={(event) => dropOnSectionTarget(event, sectionId)}
      >
        <header className="todo-section-header" data-drop-target={isDropTarget && isCollapsed ? "true" : undefined}>
          <div className="todo-section-heading-group">
            {section && (
              <button
                type="button"
                className="todo-section-handle"
                aria-label={`Reorder section ${title}`}
                title="Drag to reorder section (or press ↑ / ↓)"
                draggable
                onKeyDown={(event) => {
                  if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
                  event.preventDefault();
                  moveSectionBy(section, event.key === "ArrowUp" ? -1 : 1);
                }}
                onDragStart={(event) => {
                  event.stopPropagation();
                  event.dataTransfer.setData(SECTION_DRAG_TYPE, section.id);
                  event.dataTransfer.effectAllowed = "move";
                  setDraggedSection(section.id);
                }}
                onDragEnd={clearDrag}
              >
                <GripVertical size={15} aria-hidden="true" />
              </button>
            )}
            <h2 id={headingId} className="todo-section-title">
              {sections.length > 0 ? (
                <button
                  type="button"
                  className="todo-done-toggle"
                  aria-expanded={!isCollapsed}
                  aria-controls={listId}
                  onClick={() => toggleSectionCollapsed(key)}
                >
                  <ChevronRight size={15} aria-hidden="true" data-open={!isCollapsed || undefined} />
                  {title} <span className="todo-count">{items.length}</span>
                </button>
              ) : (
                <>
                  {title} <span className="todo-count">{items.length}</span>
                </>
              )}
            </h2>
          </div>
          {sections.length > 0 && (
            <div className="todo-section-actions">
              <Button
                disabled={busy}
                onClick={() => {
                  if (isCollapsed) toggleSectionCollapsed(key);
                  setInlineSection(key);
                  setInlineDraft("");
                }}
                title={`Add a to-do in ${title}`}
              >
                <Plus size={14} aria-hidden="true" /> Add
              </Button>
              <Button disabled={busy} onClick={() => setPicking({ sectionId })} title={`Add Board tasks to ${title}`}>
                <KanbanSquare size={14} aria-hidden="true" /> Board…
              </Button>
              {section && (
                <>
                  <IconButton
                    label={`Rename section ${title}`}
                    disabled={busy}
                    onClick={() => void renameSection(section)}
                  >
                    <Pencil size={14} aria-hidden="true" />
                  </IconButton>
                  <IconButton
                    label={`Delete section ${title}`}
                    className="todo-remove"
                    disabled={busy}
                    title="Delete section (its to-dos return to To do)"
                    onClick={() => void deleteSection(section)}
                  >
                    <Trash2 size={14} aria-hidden="true" />
                  </IconButton>
                </>
              )}
            </div>
          )}
        </header>

        {!isCollapsed && (
          <div id={listId} className="todo-section-body" data-drop-target={isDropTarget || undefined}>
            {items.length > 0 ? (
              <ul className="todo-list" aria-label={title}>
                {items.map(row)}
              </ul>
            ) : !section && sections.length === 0 ? (
              <p className="todo-all-done">Everything is done. Nice work.</p>
            ) : (
              <p className="todo-empty-section" data-drop-target={isDropTarget || undefined}>
                {isDropTarget
                  ? `Drop to move into ${title}`
                  : `Drop to-dos here, or click Add to create one in ${title}.`}
              </p>
            )}

            {inlineSection === key && (
              <form className="todo-inline-add" onSubmit={(event) => addInSection(event, sectionId)}>
                <input
                  ref={inlineInput}
                  className="todo-add-input"
                  aria-label={`New to-do in ${title}`}
                  placeholder={`Add a to-do in ${title}…`}
                  value={inlineDraft}
                  disabled={busy}
                  onChange={(event) => setInlineDraft(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Escape") {
                      setInlineSection(null);
                      setInlineDraft("");
                    }
                  }}
                />
                <Button type="submit" variant="primary" disabled={busy || !inlineDraft.trim()}>
                  Add
                </Button>
                <Button
                  variant="secondary"
                  onClick={() => {
                    setInlineSection(null);
                    setInlineDraft("");
                  }}
                >
                  Cancel
                </Button>
              </form>
            )}
          </div>
        )}
      </section>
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
    ...(sections.length ? [`${sections.length} section${sections.length === 1 ? "" : "s"}`] : []),
    ...(done.length ? [`${done.length} done`] : []),
    ...(reminders ? [`${reminders} reminder${reminders === 1 ? "" : "s"}`] : []),
  ].join(" · ");

  const hasContent = todos.length > 0 || sections.length > 0;

  return (
    <div className="workspace-page todo-page" ref={viewRef}>
      <DesignSystemScope as="main" className="todo-view" aria-label="To-do list" aria-busy={loading || busy}>
        <header className="todo-header">
          <div>
            <h1>To-do list</h1>
            {!loading && <p className="todo-counts">{hasContent ? counts : "Your next steps, in your order"}</p>}
          </div>
          <div className="todo-header-actions">
            <Button
              variant="secondary"
              disabled={busy}
              onClick={() => setCreatingSection((current) => !current)}
              title="Create a new section to group your to-dos"
            >
              <FolderPlus size={15} aria-hidden="true" /> New section
            </Button>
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
          {sections.length > 0 && (
            <select
              className="todo-add-section"
              aria-label="Section for new to-do"
              value={draftSection ?? UNSECTIONED_KEY}
              disabled={busy}
              onChange={(event) => setDraftSection(event.target.value === UNSECTIONED_KEY ? null : event.target.value)}
            >
              <option value={UNSECTIONED_KEY}>To do</option>
              {sections.map((section) => (
                <option key={section.id} value={section.id}>
                  {section.title}
                </option>
              ))}
            </select>
          )}
          <Button
            ref={pickReturn}
            disabled={busy}
            onClick={() => setPicking({ sectionId: draftSection })}
            title="Add tasks from the Board"
          >
            <KanbanSquare size={15} aria-hidden="true" /> Add from Board…
          </Button>
          <Button type="submit" variant="primary" disabled={busy || !draft.trim()}>
            Add
          </Button>
        </form>

        {creatingSection && (
          <form className="todo-new-section" onSubmit={createSection}>
            <FolderPlus size={16} aria-hidden="true" className="todo-add-icon" />
            <input
              ref={newSectionInput}
              className="todo-add-input"
              aria-label="New section name"
              placeholder="Section name (e.g. Today, Release 1.0, Waiting on…)"
              value={newSectionTitle}
              disabled={busy}
              onChange={(event) => setNewSectionTitle(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Escape") {
                  setCreatingSection(false);
                  setNewSectionTitle("");
                }
              }}
            />
            <Button type="submit" variant="primary" disabled={busy || !newSectionTitle.trim()}>
              Create section
            </Button>
            <Button
              variant="secondary"
              onClick={() => {
                setCreatingSection(false);
                setNewSectionTitle("");
              }}
            >
              Cancel
            </Button>
          </form>
        )}

        {error && (
          <Notice tone="error">
            {error}
            <Button variant="secondary" onClick={() => void load()}>
              Retry
            </Button>
          </Notice>
        )}
        {loading && !hasContent ? (
          <p className="mds-hint" role="status">
            Loading to-do list…
          </p>
        ) : !hasContent ? (
          <div className="todo-empty">
            <span className="todo-empty-icon" aria-hidden="true">
              <ListTodo size={26} />
            </span>
            <h2>Nothing to do yet</h2>
            <p>
              Type a to-do above and press Enter, organize with New section, or bring in tasks from the Board with Add
              from Board… or a column's Select… button.
            </p>
          </div>
        ) : (
          <>
            {renderSectionGroup(null)}
            {sections.map((section) => renderSectionGroup(section))}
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
              (lifecycles.get(task.id) ?? "active") === "active" && task.status !== "done" && !listedTasks.has(task.id),
          )}
          epics={epicById}
          sections={sections}
          initialSectionId={picking.sectionId}
          now={now}
          returnFocusRef={pickReturn}
          onClose={() => setPicking(null)}
          onAdd={(picked, sectionId) =>
            change(async () => {
              for (const task of picked)
                await api.createPlannerTodo({ title: "", task_id: task.id, section_id: sectionId });
            })
          }
        />
      )}
    </div>
  );
}

const OPEN_STATUSES = PLANNER_STATUSES.filter((item) => item.id !== "done");
const UNASSIGNED_EPIC = "__unassigned__";

/** Pick open Board tasks to add to the to-do list: wide layout, grouped by epic, filterable. */
function BoardTaskPicker({
  tasks,
  epics,
  sections,
  initialSectionId,
  now,
  onAdd,
  onClose,
  returnFocusRef,
}: {
  tasks: PlannerTask[];
  epics: Map<string, PlannerEpic>;
  sections: PlannerTodoSection[];
  initialSectionId: string | null;
  now: Date;
  onAdd(tasks: PlannerTask[], sectionId: string | null): Promise<void>;
  onClose(): void;
  returnFocusRef: RefObject<HTMLElement | null>;
}) {
  const [search, setSearch] = useState(""),
    [epicFilter, setEpicFilter] = useState<string>("all"),
    [statusFilter, setStatusFilter] = useState<PlannerTaskStatus | "all">("all"),
    [targetSection, setTargetSection] = useState<string | null>(initialSectionId),
    [picked, setPicked] = useState(new Set<string>()),
    [busy, setBusy] = useState(false);

  const epicOptions = useMemo(() => {
    const counts = new Map<string, number>();
    for (const task of tasks) {
      const key = task.epic_id ?? UNASSIGNED_EPIC;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    const entries: { id: string; title: string; color: string | null; count: number; position: number }[] = [];
    for (const [key, count] of counts.entries()) {
      if (key === UNASSIGNED_EPIC) {
        entries.push({ id: key, title: "Unassigned", color: null, count, position: Number.MAX_SAFE_INTEGER });
      } else {
        const epic = epics.get(key);
        entries.push({
          id: key,
          title: epic?.title ?? "Unassigned",
          color: epic?.color ?? null,
          count,
          position: epic?.position ?? Number.MAX_SAFE_INTEGER - 1,
        });
      }
    }
    return entries.sort((a, b) => a.position - b.position || a.title.localeCompare(b.title));
  }, [tasks, epics]);

  const tasksInEpic = useMemo(
    () => (epicFilter === "all" ? tasks : tasks.filter((task) => (task.epic_id ?? UNASSIGNED_EPIC) === epicFilter)),
    [tasks, epicFilter],
  );

  const needle = search.trim().toLowerCase();
  const shown = useMemo(
    () =>
      tasksInEpic.filter((task) => {
        if (statusFilter !== "all" && task.status !== statusFilter) return false;
        if (!needle) return true;
        const epicTitle = (task.epic_id && epics.get(task.epic_id)?.title) || "Unassigned";
        return (
          task.title.toLowerCase().includes(needle) ||
          epicTitle.toLowerCase().includes(needle) ||
          statusTitle(task).toLowerCase().includes(needle)
        );
      }),
    [tasksInEpic, statusFilter, needle, epics],
  );

  const groups = useMemo(() => {
    const byEpic = new Map<string, PlannerTask[]>();
    for (const task of shown) {
      const key = task.epic_id ?? UNASSIGNED_EPIC;
      const list = byEpic.get(key);
      if (list) list.push(task);
      else byEpic.set(key, [task]);
    }
    return epicOptions
      .filter((option) => byEpic.has(option.id))
      .map((option) => ({ ...option, items: byEpic.get(option.id)! }));
  }, [shown, epicOptions]);

  const chosen = tasks.filter((task) => picked.has(task.id));
  const toggleGroup = (items: PlannerTask[]) => {
    const allSelected = items.every((task) => picked.has(task.id));
    setPicked((current) => {
      const next = new Set(current);
      for (const task of items) {
        if (allSelected) next.delete(task.id);
        else next.add(task.id);
      }
      return next;
    });
  };

  const add = async () => {
    setBusy(true);
    try {
      await onAdd(chosen, targetSection);
    } finally {
      setBusy(false);
      onClose();
    }
  };

  return (
    <DesignSystemScope className="todo-picker-scope">
      <Dialog
        open
        size="wide"
        title="Add Board tasks to your to-do list"
        description="Open tasks that aren't in the list yet, grouped by epic."
        onClose={onClose}
        dismissible={!busy}
        returnFocusRef={returnFocusRef}
        actions={
          <div className="todo-picker-footer">
            <div className="todo-picker-footer-meta">
              {sections.length > 0 && (
                <label className="todo-picker-target">
                  <span>Add to</span>
                  <select
                    aria-label="Target section"
                    value={targetSection ?? UNSECTIONED_KEY}
                    disabled={busy}
                    onChange={(event) =>
                      setTargetSection(event.target.value === UNSECTIONED_KEY ? null : event.target.value)
                    }
                  >
                    <option value={UNSECTIONED_KEY}>To do</option>
                    {sections.map((section) => (
                      <option key={section.id} value={section.id}>
                        {section.title}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              {chosen.length > 0 && (
                <span className="todo-picker-selection">
                  <strong>{chosen.length}</strong> selected
                  <button
                    type="button"
                    className="todo-picker-clear"
                    disabled={busy}
                    onClick={() => setPicked(new Set())}
                  >
                    Clear
                  </button>
                </span>
              )}
            </div>
            <div className="todo-picker-footer-buttons">
              <Button variant="secondary" disabled={busy} onClick={onClose}>
                Cancel
              </Button>
              <Button variant="primary" disabled={busy || !chosen.length} onClick={() => void add()}>
                Add {chosen.length} task{chosen.length === 1 ? "" : "s"}
              </Button>
            </div>
          </div>
        }
      >
        <div className="todo-picker-controls">
          <div className="todo-picker-search-row">
            <div className="todo-picker-search">
              <Search size={15} aria-hidden="true" className="todo-picker-search-icon" />
              <input
                type="search"
                className="mds-input todo-picker-search-input"
                aria-label="Search tasks"
                placeholder="Search by task title, epic, or status…"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
              />
            </div>
            {epicOptions.length > 1 && (
              <select
                className="todo-picker-epic-filter"
                aria-label="Filter by epic"
                value={epicFilter}
                onChange={(event) => setEpicFilter(event.target.value)}
              >
                <option value="all">All epics ({tasks.length})</option>
                {epicOptions.map((option) => (
                  <option key={option.id} value={option.id}>
                    {option.title} ({option.count})
                  </option>
                ))}
              </select>
            )}
          </div>
          {tasks.length > 0 && (
            <div className="todo-picker-statuses" role="group" aria-label="Filter by status">
              <button
                type="button"
                className="todo-picker-status-chip"
                aria-pressed={statusFilter === "all"}
                onClick={() => setStatusFilter("all")}
              >
                All open <span>{tasksInEpic.length}</span>
              </button>
              {OPEN_STATUSES.map((status) => {
                const count = tasksInEpic.filter((task) => task.status === status.id).length;
                if (!count && statusFilter !== status.id) return null;
                return (
                  <button
                    key={status.id}
                    type="button"
                    className="todo-picker-status-chip"
                    aria-pressed={statusFilter === status.id}
                    onClick={() => setStatusFilter(status.id)}
                  >
                    {status.title} <span>{count}</span>
                  </button>
                );
              })}
            </div>
          )}
        </div>

        {groups.length ? (
          <div className="todo-picker-groups">
            {groups.map((group) => {
              const allSelected = group.items.every((task) => picked.has(task.id));
              return (
                <section key={group.id} className="todo-picker-group" aria-label={group.title}>
                  <header className="todo-picker-group-header">
                    <span className="todo-picker-group-name">
                      <span
                        className="todo-epic-dot"
                        style={{ background: group.color ?? "var(--mds-text-faint)" }}
                        aria-hidden="true"
                      />
                      <span>{group.title}</span>
                      <span className="todo-count">{group.items.length}</span>
                    </span>
                    <button
                      type="button"
                      className="todo-picker-group-toggle"
                      disabled={busy}
                      onClick={() => toggleGroup(group.items)}
                    >
                      {allSelected ? "Clear group" : "Select all"}
                    </button>
                  </header>
                  <ul className="todo-picker-list">
                    {group.items.map((task) => {
                      const isSelected = picked.has(task.id);
                      const due = task.due_date ? dueLabel(task.due_date, now) : null;
                      return (
                        <li key={task.id} className="todo-picker-item" data-selected={isSelected || undefined}>
                          <label className="todo-picker-row">
                            <input
                              type="checkbox"
                              className="todo-check"
                              checked={isSelected}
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
                            <span className="todo-picker-title">{task.title}</span>
                            <span className="todo-picker-badges">
                              {due && (
                                <span className="todo-chip todo-chip--due" data-tone={due.tone}>
                                  {due.text}
                                </span>
                              )}
                              <span className="todo-chip todo-chip--status" data-status={task.status}>
                                {statusTitle(task)}
                              </span>
                            </span>
                          </label>
                        </li>
                      );
                    })}
                  </ul>
                </section>
              );
            })}
          </div>
        ) : (
          <p className="mds-hint todo-picker-empty">
            {tasks.length ? "No task matches your search or filters." : "Every open Board task is already listed."}
          </p>
        )}
      </Dialog>
    </DesignSystemScope>
  );
}
