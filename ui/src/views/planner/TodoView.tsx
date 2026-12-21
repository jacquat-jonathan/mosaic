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
import { useVisibleInterval } from "../../state/visible";
import { DesignSystemScope } from "../DesignSystemScope";
import { PLANNER_STATUSES, taskLifecycles } from "./plannerModel";
import { ReminderChip, ReminderPicker } from "./ReminderPicker";
import {
  describeTodo,
  dueLabel,
  endOfSectionBefore,
  openInSection,
  pickerEpicOptions,
  pickerGroups,
  pickerMatches,
  sectionDropBefore,
  statusTitle,
  stepBefore,
  tasksInEpicFilter,
  todoDropBefore,
} from "./todoModel";
import "./todoView.css";
import { DRAG_TYPE, SECTION_DRAG_TYPE, useTodoDrag } from "./useTodoDrag";
import { useTodoStorage } from "./useTodoStorage";
import { t, tc, tn, tx } from "../../i18n";

const UNSECTIONED_KEY = "__none__";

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
    [picking, setPicking] = useState<{ sectionId: string | null } | null>(null);
  const {
    dragged,
    drop,
    setDrop,
    dropSection,
    setDropSection,
    draggedSection,
    sectionDrop,
    setSectionDrop,
    clearDrag,
    startTodoDrag,
    dragOverTodo,
    dragOverSectionTarget,
    startSectionDrag,
  } = useTodoDrag();
  const [now, setNow] = useState(() => new Date());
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
  // Called here so that its effect (re-read the collapsed sections) keeps its place, right after the load.
  const { collapsed, toggleSectionCollapsed, doneOpen, toggleDone } = useTodoStorage(root);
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
  useVisibleInterval(() => setNow(new Date()), 60_000);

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
    const title = await useUi.getState().askText({ title: t("Rename section"), value: section.title });
    if (!title?.trim() || title.trim() === section.title) return;
    await change(() => api.updatePlannerTodoSection(section.id, section.revision, title.trim()));
  };

  const deleteSection = (section: PlannerTodoSection) =>
    change(() => api.deletePlannerTodoSection(section.id, section.revision));

  const rename = async (todo: PlannerTodo) => {
    const title = await useUi.getState().askText({ title: t("Rename to-do"), value: todo.title });
    if (!title?.trim() || title.trim() === todo.title) return;
    await change(() => api.updatePlannerTodo(todo.id, { expected_revision: todo.revision, title: title.trim() }));
  };

  /** Puts an open to-do in `sectionId` before `before` (an id, or null for the end of that section). */
  const place = (todo: PlannerTodo, before: string | null, sectionId: string | null) => {
    if (before === null) before = endOfSectionBefore(todos, open, todo.id, sectionId);
    return change(() => api.movePlannerTodo(todo.id, todo.revision, before, sectionId));
  };

  const move = (todo: PlannerTodo, offset: -1 | 1) => {
    const sectionId = todo.section_id ?? null;
    const before = stepBefore(openInSection(open, sectionId), todo.id, offset);
    if (before === undefined) return;
    void place(todo, before, sectionId).then(() =>
      viewRef.current?.querySelector<HTMLElement>(`[data-todo-id="${CSS.escape(todo.id)}"] .todo-handle`)?.focus(),
    );
  };

  const moveSectionBy = (section: PlannerTodoSection, offset: -1 | 1) => {
    const before = stepBefore(sections, section.id, offset);
    if (before === undefined) return;
    void change(() => api.movePlannerTodoSection(section.id, section.revision, before)).then(() =>
      viewRef.current
        ?.querySelector<HTMLElement>(`[data-section-id="${CSS.escape(section.id)}"] .todo-section-handle`)
        ?.focus(),
    );
  };

  const listedTasks = new Set(todos.map((todo) => todo.task_id));
  const setReminder = (todo: PlannerTodo, value: string | null) =>
    change(() => api.setPlannerTodoReminder(todo.id, todo.revision, value));

  const dropOnTodo = (event: DragEvent<HTMLLIElement>, todo: PlannerTodo) => {
    if (!dragged && !event.dataTransfer.types.includes(DRAG_TYPE)) return;
    event.preventDefault();
    event.stopPropagation();
    const draggedId = dragged || event.dataTransfer.getData(DRAG_TYPE);
    const source = open.find((item) => item.id === draggedId);
    const target = drop;
    clearDrag();
    if (!source) return;
    const before = todoDropBefore(open, source, todo, target);
    if (before === undefined) return;
    void place(source, before, todo.section_id ?? null);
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
      if (!source) return;
      const before = sectionDropBefore(sections, source, sectionId, target);
      if (before === undefined) return;
      void change(() => api.movePlannerTodoSection(source.id, source.revision, before));
    }
  };

  const row = (todo: PlannerTodo) => {
    const shown = describeTodo(todo, taskById, epicById, lifecycles),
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
      // biome-ignore lint/a11y/noNoninteractiveElementInteractions: a11y baseline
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
            aria-label={t("Reorder {title}", { title: shown.title })}
            aria-description={t("Drag anywhere on the row, or press the Up and Down arrow keys, to move it.")}
            title={t("Drag to reorder or move between sections (or Alt+↑ / Alt+↓)")}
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
          aria-label={
            complete
              ? t("Mark {title} not done", { title: shown.title })
              : t("Mark {title} done", { title: shown.title })
          }
          onChange={() =>
            void change(() => api.updatePlannerTodo(todo.id, { expected_revision: todo.revision, done: !complete }))
          }
        />
        <div className="todo-main">
          {/** biome-ignore lint/a11y/noNoninteractiveElementInteractions: a11y baseline */}
          {/** biome-ignore lint/a11y/noStaticElementInteractions: a11y baseline */}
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
                  <span className="todo-chip todo-chip--epic" title={t("Board task")}>
                    <KanbanSquare size={12} aria-hidden="true" />
                    <span
                      className="todo-epic-dot"
                      style={{ background: shown.epic?.color ?? "var(--mds-text-faint)" }}
                      aria-hidden="true"
                    />
                    {shown.epic?.title ?? t("Unassigned")}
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
              aria-label={t("Move {title} to section", { title: shown.title })}
              value={todo.section_id ?? UNSECTIONED_KEY}
              disabled={busy}
              onChange={(event) => {
                const nextSection = event.target.value === UNSECTIONED_KEY ? null : event.target.value;
                if (nextSection !== (todo.section_id ?? null)) void place(todo, null, nextSection);
              }}
            >
              <option value={UNSECTIONED_KEY}>{t("To do")}</option>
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
            <IconButton
              label={t("Open {title} on the Board", { title: shown.title })}
              onClick={() => openBoardTask(shown.task!.id)}
            >
              <SquareArrowOutUpRight size={15} aria-hidden="true" />
            </IconButton>
          )}
          {!todo.task_id && (
            <IconButton
              label={t("Rename {title}", { title: shown.title })}
              disabled={busy}
              onClick={() => void rename(todo)}
            >
              <Pencil size={15} aria-hidden="true" />
            </IconButton>
          )}
          <IconButton
            label={t("Remove {title} from the to-do list", { title: shown.title })}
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
    const title = section?.title ?? t("To do");
    const items = open.filter((todo) => (todo.section_id ?? null) === sectionId);
    const isCollapsed = collapsed.has(key);
    const isDropTarget = dropSection === sectionId;
    const isSectionDragging = !!section && draggedSection === section.id;
    const headingId = `todo-section-heading-${key}`;
    const listId = `todo-section-list-${key}`;

    return (
      // biome-ignore lint/a11y/noNoninteractiveElementInteractions: a11y baseline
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
                aria-label={t("Reorder section {title}", { title })}
                title={t("Drag to reorder section (or press ↑ / ↓)")}
                draggable
                onKeyDown={(event) => {
                  if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
                  event.preventDefault();
                  moveSectionBy(section, event.key === "ArrowUp" ? -1 : 1);
                }}
                onDragStart={(event) => startSectionDrag(event, section)}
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
                title={t("Add a to-do in {title}", { title })}
              >
                <Plus size={14} aria-hidden="true" /> {t("Add")}
              </Button>
              <Button
                disabled={busy}
                onClick={() => setPicking({ sectionId })}
                title={t("Add Board tasks to {title}", { title })}
              >
                <KanbanSquare size={14} aria-hidden="true" /> {t("Board…")}
              </Button>
              {section && (
                <>
                  <IconButton
                    label={t("Rename section {title}", { title })}
                    disabled={busy}
                    onClick={() => void renameSection(section)}
                  >
                    <Pencil size={14} aria-hidden="true" />
                  </IconButton>
                  <IconButton
                    label={t("Delete section {title}", { title })}
                    className="todo-remove"
                    disabled={busy}
                    title={t("Delete section (its to-dos return to To do)")}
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
              <p className="todo-all-done">{t("Everything is done. Nice work.")}</p>
            ) : (
              <p className="todo-empty-section" data-drop-target={isDropTarget || undefined}>
                {isDropTarget
                  ? t("Drop to move into {title}", { title })
                  : t("Drop to-dos here, or click Add to create one in {title}.", { title })}
              </p>
            )}

            {inlineSection === key && (
              <form className="todo-inline-add" onSubmit={(event) => addInSection(event, sectionId)}>
                <input
                  ref={inlineInput}
                  className="todo-add-input"
                  aria-label={t("New to-do in {title}", { title })}
                  placeholder={t("Add a to-do in {title}…", { title })}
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
                  {t("Add")}
                </Button>
                <Button
                  variant="secondary"
                  onClick={() => {
                    setInlineSection(null);
                    setInlineDraft("");
                  }}
                >
                  {t("Cancel")}
                </Button>
              </form>
            )}
          </div>
        )}
      </section>
    );
  };

  const counts = [
    tc("to-do count", "{count} to do", { count: open.length }),
    ...(sections.length ? [tn(sections.length, "{count} section", "{count} sections")] : []),
    ...(done.length ? [tc("to-do count", "{count} done", { count: done.length })] : []),
    ...(reminders ? [tn(reminders, "{count} reminder", "{count} reminders")] : []),
  ].join(" · ");

  const hasContent = todos.length > 0 || sections.length > 0;

  return (
    <div className="workspace-page todo-page" ref={viewRef}>
      <DesignSystemScope as="main" className="todo-view" aria-label={t("To-do list")} aria-busy={loading || busy}>
        <header className="todo-header">
          <div>
            <h1>{t("To-do list")}</h1>
            {!loading && <p className="todo-counts">{hasContent ? counts : t("Your next steps, in your order")}</p>}
          </div>
          <div className="todo-header-actions">
            <Button
              variant="secondary"
              disabled={busy}
              onClick={() => setCreatingSection((current) => !current)}
              title={t("Create a new section to group your to-dos")}
            >
              <FolderPlus size={15} aria-hidden="true" /> {t("New section")}
            </Button>
          </div>
        </header>

        <form className="todo-add" onSubmit={add}>
          <Plus size={18} aria-hidden="true" className="todo-add-icon" />
          <input
            ref={addInput}
            className="todo-add-input"
            aria-label={t("New to-do")}
            placeholder={t("Add a to-do and press Enter")}
            value={draft}
            disabled={busy}
            onChange={(event) => setDraft(event.target.value)}
          />
          {sections.length > 0 && (
            <select
              className="todo-add-section"
              aria-label={t("Section for new to-do")}
              value={draftSection ?? UNSECTIONED_KEY}
              disabled={busy}
              onChange={(event) => setDraftSection(event.target.value === UNSECTIONED_KEY ? null : event.target.value)}
            >
              <option value={UNSECTIONED_KEY}>{t("To do")}</option>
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
            title={t("Add tasks from the Board")}
          >
            <KanbanSquare size={15} aria-hidden="true" /> {t("Add from Board…")}
          </Button>
          <Button type="submit" variant="primary" disabled={busy || !draft.trim()}>
            {t("Add")}
          </Button>
        </form>

        {creatingSection && (
          <form className="todo-new-section" onSubmit={createSection}>
            <FolderPlus size={16} aria-hidden="true" className="todo-add-icon" />
            <input
              ref={newSectionInput}
              className="todo-add-input"
              aria-label={t("New section name")}
              placeholder={t("Section name (e.g. Today, Release 1.0, Waiting on…)")}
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
              {t("Create section")}
            </Button>
            <Button
              variant="secondary"
              onClick={() => {
                setCreatingSection(false);
                setNewSectionTitle("");
              }}
            >
              {t("Cancel")}
            </Button>
          </form>
        )}

        {error && (
          <Notice tone="error">
            {error}
            <Button variant="secondary" onClick={() => void load()}>
              {t("Retry")}
            </Button>
          </Notice>
        )}
        {loading && !hasContent ? (
          <p className="mds-hint" role="status">
            {t("Loading to-do list…")}
          </p>
        ) : !hasContent ? (
          <div className="todo-empty">
            <span className="todo-empty-icon" aria-hidden="true">
              <ListTodo size={26} />
            </span>
            <h2>{t("Nothing to do yet")}</h2>
            <p>
              {t(
                "Type a to-do above and press Enter, organize with New section, or bring in tasks from the Board with Add from Board… or a column's Select… button.",
              )}
            </p>
          </div>
        ) : (
          <>
            {renderSectionGroup(null)}
            {sections.map((section) => renderSectionGroup(section))}
            {done.length > 0 && (
              <section className="todo-section todo-done" aria-label={tc("section of finished to-dos", "Done")}>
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
                      {tx(
                        "Done <span>{count}</span>",
                        { span: (text) => <span className="todo-count">{text}</span> },
                        { count: done.length },
                      )}
                    </button>
                  </h2>
                  <Button disabled={busy} onClick={() => void change(() => api.clearCompletedPlannerTodos())}>
                    {t("Clear completed")}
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

  const epicOptions = useMemo(() => pickerEpicOptions(tasks, epics), [tasks, epics]);

  const tasksInEpic = useMemo(() => tasksInEpicFilter(tasks, epicFilter), [tasks, epicFilter]);

  const needle = search.trim().toLowerCase();
  const shown = useMemo(
    () => pickerMatches(tasksInEpic, statusFilter, needle, epics),
    [tasksInEpic, statusFilter, needle, epics],
  );

  const groups = useMemo(() => pickerGroups(shown, epicOptions), [shown, epicOptions]);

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
        title={t("Add Board tasks to your to-do list")}
        description={t("Open tasks that aren't in the list yet, grouped by epic.")}
        onClose={onClose}
        dismissible={!busy}
        returnFocusRef={returnFocusRef}
        actions={
          <div className="todo-picker-footer">
            <div className="todo-picker-footer-meta">
              {sections.length > 0 && (
                <label className="todo-picker-target">
                  <span>{t("Add to")}</span>
                  <select
                    aria-label={t("Target section")}
                    value={targetSection ?? UNSECTIONED_KEY}
                    disabled={busy}
                    onChange={(event) =>
                      setTargetSection(event.target.value === UNSECTIONED_KEY ? null : event.target.value)
                    }
                  >
                    <option value={UNSECTIONED_KEY}>{t("To do")}</option>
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
                  {tx(
                    "<strong>{count}</strong> selected",
                    { strong: (text) => <strong>{text}</strong> },
                    { count: chosen.length },
                  )}
                  <button
                    type="button"
                    className="todo-picker-clear"
                    disabled={busy}
                    onClick={() => setPicked(new Set())}
                  >
                    {t("Clear")}
                  </button>
                </span>
              )}
            </div>
            <div className="todo-picker-footer-buttons">
              <Button variant="secondary" disabled={busy} onClick={onClose}>
                {t("Cancel")}
              </Button>
              <Button variant="primary" disabled={busy || !chosen.length} onClick={() => void add()}>
                {tn(chosen.length, "Add {count} task", "Add {count} tasks")}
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
                aria-label={t("Search tasks")}
                placeholder={t("Search by task title, epic, or status…")}
                value={search}
                onChange={(event) => setSearch(event.target.value)}
              />
            </div>
            {epicOptions.length > 1 && (
              <select
                className="todo-picker-epic-filter"
                aria-label={t("Filter by epic")}
                value={epicFilter}
                onChange={(event) => setEpicFilter(event.target.value)}
              >
                <option value="all">{t("All epics ({count})", { count: tasks.length })}</option>
                {epicOptions.map((option) => (
                  <option key={option.id} value={option.id}>
                    {option.title} ({option.count})
                  </option>
                ))}
              </select>
            )}
          </div>
          {tasks.length > 0 && (
            <div className="todo-picker-statuses" role="group" aria-label={t("Filter by status")}>
              <button
                type="button"
                className="todo-picker-status-chip"
                aria-pressed={statusFilter === "all"}
                onClick={() => setStatusFilter("all")}
              >
                {tx(
                  "All open <span>{count}</span>",
                  { span: (text) => <span>{text}</span> },
                  { count: tasksInEpic.length },
                )}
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
                    {t(status.title)} <span>{count}</span>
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
                      {allSelected ? t("Clear group") : t("Select all")}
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
            {tasks.length
              ? t("No task matches your search or filters.")
              : t("Every open Board task is already listed.")}
          </p>
        )}
      </Dialog>
    </DesignSystemScope>
  );
}
