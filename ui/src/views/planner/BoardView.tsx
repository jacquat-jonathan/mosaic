import { PlannerUnavailable } from "./PlannerUnavailable";
import { Filter, Link2, Repeat } from "lucide-react";
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type KeyboardEvent,
  type MouseEvent,
} from "react";
import { Badge, Button, Notice, SegmentedControl, Select, TextField } from "../../design-system/components";
import {
  BoardCard,
  BoardColumn,
  BoardDropIndicator,
  BoardGrid,
  EpicHeader,
  EpicLane,
  PlannerExportMenu,
} from "../../design-system/planning";
import "../../design-system/planning.css";
import { DesignSystemScope } from "../DesignSystemScope";
import "./boardView.css";
import { api, inTauri } from "../../ipc/api";
import { onPlannerReload, type PlannerReload } from "../../state/plannerChanges";
import {
  errorMessage,
  type PlannerEpic,
  type PlannerSummary,
  type PlannerTask,
  type PlannerTaskStatus,
} from "../../ipc/types";
import { takeBoardTask, useBoardTask } from "../../state/boardTask";
import { registerDraft } from "../../state/drafts";
import { runWorkflowItem } from "../../state/runOn";
import { showMenuWhenReady, useUi } from "../../state/ui";
import { useVault } from "../../state/vault";
import { activeView, hasFilters, useBoardViews, type BoardLayout } from "../../state/boardViews";
import { openEpicAsCanvas } from "../../state/epicCanvas";
import { TimelineView } from "./TimelineView";
import { TaskEditor, type TaskDraft } from "./TaskEditor";
import { ReminderChip } from "./ReminderPicker";
import { viewPath } from "../specialTabs";
import { EpicEditor, EpicHistoryDialog } from "./EpicEditor";
import { addToTodoAction, archiveAction, ColumnTasksDialog } from "./ColumnTasksDialog";
import { treeAutoScrollStep } from "../treeAutoScroll";
import { loadCollapsedLanes, saveCollapsedLanes } from "./boardCollapse";
import { isoDay, sessionHours } from "./calendarModel";
import { BOARD_TASK_DRAG, setBoardTaskDrag } from "./taskDrag";
import { describeRepeat } from "./taskRepeat";
import {
  descendantsFrom,
  openBlockers,
  openSubtaskCount,
  PLANNER_STATUSES,
  reorderEpics,
  reorderTasks,
  swimlanes,
  taskChildren,
  taskLifecycles,
} from "./plannerModel";

const DRAG_TYPE = BOARD_TASK_DRAG;
const EPIC_DRAG_TYPE = "application/x-mosaic-planner-epic";
const DEFAULT_EPIC_COLOR = "#6477d4";
const BOARD = viewPath("board");
export function BoardView() {
  const unavailable = useVault((state) => state.vault?.planner_unavailable);
  return unavailable ? (
    <DesignSystemScope>
      <PlannerUnavailable />
    </DesignSystemScope>
  ) : (
    <AvailableBoardView />
  );
}

function AvailableBoardView() {
  const boardId = useId();
  const vault = useVault((state) => state.vault);
  const root = vault?.root ?? "";
  const [summary, setSummary] = useState<PlannerSummary | null>(null),
    [epics, setEpics] = useState<PlannerEpic[]>([]),
    [tasks, setTasks] = useState<PlannerTask[]>([]);
  const [loading, setLoading] = useState(true),
    [error, setError] = useState<string | null>(null),
    [lifecycle, setLifecycle] = useState<"active" | "archived" | "trash">("active");
  const [selectedId, setSelectedId] = useState<string | null>(null),
    [historyEpic, setHistoryEpic] = useState<PlannerEpic | null>(null),
    [todoNotice, setTodoNotice] = useState<string | null>(null),
    [columnPick, setColumnPick] = useState<{ title: string; tasks: PlannerTask[] } | null>(null),
    [epicEditor, setEpicEditor] = useState<PlannerEpic | "new" | null>(null),
    [draggedId, setDraggedId] = useState<string | null>(null),
    [draggedEpicId, setDraggedEpicId] = useState<string | null>(null),
    [epicDropTarget, setEpicDropTarget] = useState<string | null | undefined>(undefined),
    [epicsBusy, setEpicsBusy] = useState(false),
    [dropTarget, setDropTarget] = useState<string | null>(null),
    // The board remounts per vault (SpecialView keys it by root), so loading once is enough.
    [collapsed, setCollapsed] = useState(() => loadCollapsedLanes(root)),
    [busy, setBusy] = useState(new Set<string>());
  useEffect(() => saveCollapsedLanes(root, collapsed), [root, collapsed]);
  // Search and filters live in a store shared with the Board's sidebar of saved views.
  useLayoutEffect(() => useBoardViews.getState().use(root), [root]);
  const filters = useBoardViews((state) => state.filters);
  const { search, status: statusFilter, epic: epicFilter, layout } = filters;
  const savedViews = useBoardViews((state) => state.views);
  const epicNames = useBoardViews((state) => state.epicNames);
  const setFilters = useBoardViews.getState().setFilters;
  const currentView = activeView(savedViews, filters);
  const saveCurrentView = async () => {
    const name = await useUi
      .getState()
      .askText({ title: "Save view", value: "", placeholder: "View name, e.g. Blocked this sprint" });
    if (!name?.trim()) return;
    const view = useBoardViews.getState().save(name);
    if (view) {
      useUi.setState({ destination: "board", leftSidebar: true });
      useUi.getState().showMessage({ text: `Saved “${view.name}”. It's in the Board's sidebar.`, tone: "info" });
    }
  };
  const mounted = useRef(true),
    loadVersion = useRef(0),
    /** Changes made elsewhere reload the Board; its own reloads tell it which revision it shows. */
    reloads = useRef<PlannerReload | null>(null);
  const isCurrent = useCallback(() => mounted.current && vault === useVault.getState().vault, [vault]);
  // The open task editor's unsaved edits. Leaving the Board, or opening another task, asks about them first.
  const draft = useRef<TaskDraft | null>(null),
    [drafting, setDrafting] = useState(false),
    selectedRef = useRef(selectedId),
    /** A task requested from elsewhere, kept while the Board switches to its active tasks. */
    heldTask = useRef<string | null>(null);
  selectedRef.current = selectedId;
  const onDraft = useCallback((next: TaskDraft | null) => {
    draft.current = next;
    setDrafting(!!next);
  }, []);
  useEffect(() => {
    if (!drafting) return;
    const unregister = registerDraft(BOARD, () => draft.current?.leave() ?? Promise.resolve(true));
    const beforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", beforeUnload);
    return () => {
      unregister();
      window.removeEventListener("beforeunload", beforeUnload);
    };
  }, [drafting]);
  const editing = () => !!draft.current?.dirty();
  /** True when the editor has no unsaved edits, or the person chose to discard them. */
  const leaveEditor = () => draft.current?.leave() ?? Promise.resolve(true);
  /** Whether the person chose to keep the editor's unsaved edits. Asks only when there are some. */
  const keepsEdits = async () => editing() && !(await leaveEditor());
  /** Opens a task in the editor, asking first about unsaved edits to another one. */
  const choose = (id: string, then?: () => void) => {
    const select = () => {
      if (!isCurrent()) return;
      setSelectedId(id);
      then?.();
    };
    if (id === selectedRef.current || !editing()) return select();
    void leaveEditor().then((ok) => ok && select());
  };
  const chooseRef = useRef(choose);
  chooseRef.current = choose;
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      loadVersion.current++;
    };
  }, []);
  const epicReturn = useRef<HTMLElement | null>(null),
    historyReturn = useRef<HTMLElement | null>(null),
    columnReturn = useRef<HTMLElement | null>(null);
  const retryFocus = useRef(false),
    retryTask = useRef<string | null>(null),
    boardHeading = useRef<HTMLHeadingElement>(null),
    retryButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!loading && retryFocus.current) {
      (error ? retryButton.current : boardHeading.current)?.focus();
      retryFocus.current = false;
    }
  }, [loading, error]);
  const boardScrollRef = useRef<HTMLDivElement>(null),
    epicScrollFrame = useRef<number | null>(null),
    epicScrollStep = useRef(0);
  const stopEpicAutoScroll = () => {
    epicScrollStep.current = 0;
    if (epicScrollFrame.current !== null) cancelAnimationFrame(epicScrollFrame.current);
    epicScrollFrame.current = null;
  };
  const epicAutoScrollFrame = () => {
    epicScrollFrame.current = null;
    const board = boardScrollRef.current,
      step = epicScrollStep.current;
    if (!board || step === 0) return;
    const before = board.scrollTop;
    board.scrollTop += step;
    if (board.scrollTop === before) return;
    epicScrollFrame.current = requestAnimationFrame(epicAutoScrollFrame);
  };
  const updateEpicAutoScroll = (clientY: number) => {
    const board = boardScrollRef.current;
    if (!board) return;
    const bounds = board.getBoundingClientRect();
    epicScrollStep.current = treeAutoScrollStep(clientY, bounds.top, bounds.bottom);
    if (epicScrollStep.current === 0) return stopEpicAutoScroll();
    if (epicScrollFrame.current === null) epicScrollFrame.current = requestAnimationFrame(epicAutoScrollFrame);
  };
  useEffect(
    () => () => {
      epicScrollStep.current = 0;
      if (epicScrollFrame.current !== null) cancelAnimationFrame(epicScrollFrame.current);
      epicScrollFrame.current = null;
    },
    [],
  );
  /** Clears what could hide a task in this epic. */
  const reveal = useCallback((epicId: string | null) => {
    setCollapsed((current) => {
      const next = new Set(current);
      next.delete(epicId ?? "__unassigned");
      return next;
    });
    useBoardViews.getState().apply(null);
  }, []);
  /** `retry` is the requested task that the failed load before this one couldn't select. */
  const load = useCallback(
    async (retry: string | null = null) => {
      if (!root || !isCurrent()) return;
      const version = ++loadVersion.current;
      const valid = () => isCurrent() && version === loadVersion.current;
      setLoading(true);
      try {
        // The revision is read first: the tasks read after it are at least that recent.
        const nextSummary = await api.plannerSummary();
        const historical = lifecycle !== "active",
          trashed = lifecycle === "trash",
          [rawEpics, rawTasks] = await Promise.all([
            api.plannerEpics(historical, trashed),
            api.plannerTasks(historical, trashed),
          ]),
          taskLifecycle = taskLifecycles(rawTasks, rawEpics),
          nextTasks = rawTasks.filter((item) => taskLifecycle.get(item.id) === lifecycle),
          nextEpics = rawEpics.filter(
            (item) =>
              (lifecycle === "active"
                ? !item.archived_at && !item.trashed_at
                : lifecycle === "archived"
                  ? !!item.archived_at && !item.trashed_at
                  : !!item.trashed_at) || nextTasks.some((task) => task.epic_id === item.id),
          );
        if (!valid()) return;
        reloads.current?.applied(nextSummary.revision);
        setSummary(nextSummary);
        setEpics(nextEpics);
        setTasks(nextTasks);
        useBoardViews.getState().setEpicNames(Object.fromEntries(rawEpics.map((item) => [item.id, item.title])));
        const wanted = takeBoardTask() ?? (lifecycle === "active" ? heldTask.current : null) ?? retry,
          requested = lifecycle === "active" ? nextTasks.find((item) => item.id === wanted) : undefined;
        if (lifecycle === "active") heldTask.current = null;
        // Unsaved edits to the open task are asked about before the requested task replaces it.
        const ask =
          !!requested &&
          requested.id !== selectedRef.current &&
          nextTasks.some((item) => item.id === selectedRef.current) &&
          !!draft.current?.dirty();
        if (requested) {
          if (!ask) reveal(requested.epic_id);
          // The task's editor takes the focus, also after Retry.
          retryFocus.current = false;
        }
        retryTask.current = null;
        setSelectedId(
          (current) =>
            (ask ? undefined : requested?.id) ?? (nextTasks.some((item) => item.id === current) ? current : null),
        );
        if (ask) chooseRef.current(requested.id, () => reveal(requested.epic_id));
        setError(null);
      } catch (e) {
        if (valid()) {
          retryTask.current = takeBoardTask() ?? retry;
          setError(errorMessage(e));
        }
      } finally {
        if (valid()) setLoading(false);
      }
    },
    [root, lifecycle, isCurrent, reveal],
  );
  useEffect(() => {
    setSelectedId(null);
    void load();
  }, [load]);
  const request = useBoardTask((state) => state.request);
  // biome-ignore lint/correctness/useExhaustiveDependencies: only a new request reloads; a load under way takes it
  useEffect(() => {
    if (!request) return;
    if (lifecycle === "active") {
      if (!loading) void load();
    } else if (!draft.current?.dirty()) setLifecycle("active");
    else {
      // Switching to the active tasks closes the editor: the request waits for the person's answer.
      const id = takeBoardTask();
      if (!id) return;
      void leaveEditor().then((ok) => {
        if (!ok || !isCurrent()) return;
        heldTask.current = id;
        setLifecycle("active");
      });
    }
  }, [request]);
  useEffect(() => {
    const subscription = onPlannerReload(root, () => void load());
    reloads.current = subscription;
    return () => subscription.stop();
  }, [root, load]);
  const focusTask = (id: string) =>
    requestAnimationFrame(() => {
      // The card, or the timeline's bar, of the task.
      const page = document.getElementById(boardId);
      const target = [...(page?.querySelectorAll<HTMLElement>("[data-task-id]") ?? [])].find(
        (element) => element.dataset.taskId === id,
      );
      (target ?? boardHeading.current)?.focus();
    });
  const selected = tasks.find((task) => task.id === selectedId) ?? null;
  const allLanes = useMemo(() => swimlanes(epics, tasks), [epics, tasks]);
  const hierarchy = useMemo(() => taskChildren(tasks), [tasks]);
  const lanes = allLanes
    .filter((lane) => !epicFilter || (epicFilter === "__unassigned" ? lane.id === null : lane.id === epicFilter))
    .map((lane) => ({
      ...lane,
      tasks: lane.tasks.filter((task) => {
        const needle = search.trim().toLowerCase();
        if (!statusFilter && !needle) return true;
        const family = [task, ...descendantsFrom(hierarchy, task.id)];
        return (
          (!statusFilter || family.some((item) => item.status === statusFilter)) &&
          (!needle || family.some((item) => `${item.title}\n${item.description}`.toLowerCase().includes(needle)))
        );
      }),
    }));
  const setTaskBusy = (id: string, on: boolean) =>
    setBusy((current) => {
      const next = new Set(current);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });
  const moveEpic = async (movedId: string, beforeId: string | null) => {
    if (!isCurrent() || lifecycle !== "active" || epicFilter || epicsBusy) return;
    const next = reorderEpics(epics, movedId, beforeId),
      changed = next.filter((item) => epics.find((epic) => epic.id === item.id)?.position !== item.position);
    if (!changed.length) return;
    setEpicsBusy(true);
    setError(null);
    try {
      // The core renumbers the epics itself when there is no gap left before the target.
      const current = epics.find((item) => item.id === movedId)!;
      await api.updatePlannerEpic(
        movedId,
        beforeId === null
          ? { expected_revision: current.revision, position: next.find((item) => item.id === movedId)!.position }
          : { expected_revision: current.revision, before_id: beforeId },
      );
      await load();
    } catch (reason) {
      // load() clears the error when it succeeds, so reload first and report after.
      const message = errorMessage(reason);
      await load();
      if (isCurrent()) setError(message);
    } finally {
      setEpicsBusy(false);
      setDraggedEpicId(null);
      setEpicDropTarget(undefined);
    }
  };
  const futurePolicy = async (taskId: string) => {
    const now = new Date(),
      // All-day sessions are local dates, and the core compares them with the local date too.
      today = isoDay(now),
      future = (await api.plannerWorkSessions(taskId, false)).filter((session) =>
        session.all_day ? session.start_value > today : session.start_value > now.toISOString(),
      );
    if (!isCurrent()) return null;
    if (!future.length) return "cancel" as const;
    if (
      await useUi.getState().ask({
        title: "Cancel future work sessions?",
        body: `${future.length} future session${future.length === 1 ? "" : "s"} can be cancelled now.`,
        confirmLabel: "Cancel sessions",
      })
    )
      return "cancel" as const;
    if (!isCurrent()) return null;
    if (
      await useUi.getState().ask({
        title: "Keep future work sessions?",
        body: "They will remain visible after this task is completed.",
        confirmLabel: "Keep sessions",
      })
    )
      return "keep" as const;
    return null;
  };
  const endDrag = () => {
    setDraggedId(null);
    setDropTarget(null);
  };
  const act = async (
    task: PlannerTask,
    epicId: string | null,
    status: PlannerTaskStatus,
    requestedPosition?: number,
    beforeId?: string,
  ) => {
    if (!isCurrent() || busy.has(task.id) || task.archived_at) return;
    // Moving the edited task gives it a new revision, which resets its editor.
    if (task.id === selectedRef.current && (await keepsEdits())) return endDrag();
    if (!isCurrent()) return;
    setTaskBusy(task.id, true);
    setError(null);
    try {
      let current = task;
      const position =
        requestedPosition ??
        Math.max(
          0,
          ...tasks
            .filter(
              (item) =>
                item.id !== task.id &&
                item.epic_id === epicId &&
                item.parent_id === task.parent_id &&
                item.status === status,
            )
            .map((item) => item.position),
        ) + 1024;
      if (current.status === "done" && status !== "done")
        current = await api.reopenPlannerTask(current.id, current.revision);
      if (!mounted.current || root !== useVault.getState().vault?.root) return;
      if (
        current.epic_id !== epicId ||
        (status !== "done" && current.status !== status) ||
        requestedPosition !== undefined ||
        beforeId !== undefined
      )
        current = await api.movePlannerTask(current.id, {
          expected_revision: current.revision,
          epic_id: epicId,
          parent_id: current.parent_id,
          status: status === "done" ? current.status : status,
          position,
          // Only into the target's own column: a task that is about to be completed moves in its old one.
          before_id: status !== "done" || current.status === "done" ? beforeId : undefined,
        });
      if (!mounted.current || root !== useVault.getState().vault?.root) return;
      if (status === "done" && current.status !== "done") {
        const open = openSubtaskCount(tasks, current.id) > 0;
        if (
          open &&
          !(await useUi.getState().ask({
            title: "Complete task with unfinished subtasks?",
            body: "The subtasks will remain incomplete.",
            confirmLabel: "Complete task",
          }))
        )
          return;
        if (!mounted.current || root !== useVault.getState().vault?.root) return;
        const policy = await futurePolicy(current.id);
        if (!policy || !mounted.current || root !== useVault.getState().vault?.root) return;
        current = await api.completePlannerTask(current.id, current.revision, open, policy);
      }
      // The editor stays on a task with unsaved edits.
      if (!editing()) setSelectedId(current.id);
      await load();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setTaskBusy(task.id, false);
      setDraggedId(null);
      setDropTarget(null);
    }
  };
  const dropBefore = async (target: PlannerTask, dragged: PlannerTask) => {
    if (!isCurrent() || busy.has(dragged.id) || dragged.archived_at) return;
    const siblings = tasks.filter(
        (item) =>
          item.id !== dragged.id &&
          item.epic_id === target.epic_id &&
          item.parent_id === target.parent_id &&
          item.status === target.status,
      ),
      // reorderTasks renumbers the column when there is no gap left before the target.
      placed = reorderTasks(
        [...siblings, { ...dragged, epic_id: target.epic_id, parent_id: target.parent_id, status: target.status }],
        dragged.id,
        target.id,
      ),
      position = placed.find((item) => item.id === dragged.id)!.position,
      shifted = placed.filter(
        (item) =>
          item.id !== dragged.id && siblings.find((sibling) => sibling.id === item.id)?.position !== item.position,
      );
    // Moving or renumbering the edited task gives it a new revision, which resets its editor. Asked before
    // anything is written, so Cancel leaves the column as it was.
    if ([dragged, ...shifted].some((item) => item.id === selectedRef.current) && (await keepsEdits())) return endDrag();
    // The core places the task and renumbers the column in one step, unless the drop completes it.
    if (target.status !== "done" || dragged.status === "done")
      return act(dragged, target.epic_id, target.status, undefined, target.id);
    try {
      for (const item of shifted) {
        if (!isCurrent()) return;
        await api.movePlannerTask(item.id, {
          expected_revision: item.revision,
          epic_id: item.epic_id,
          parent_id: item.parent_id,
          status: item.status,
          position: item.position,
        });
      }
    } catch (reason) {
      const message = errorMessage(reason);
      await load();
      if (isCurrent()) setError(message);
      return;
    }
    await act(dragged, target.epic_id, target.status, position);
  };
  const createTask = async (epicId: string | null) => {
    if ((await keepsEdits()) || !isCurrent()) return;
    const epicTitle = epics.find((item) => item.id === epicId)?.title;
    const title = await useUi.getState().askText({
      title: epicTitle ? `New task in ${epicTitle}` : "New task",
      value: "",
      placeholder: "What needs doing?",
    });
    if (!title?.trim() || !isCurrent()) return;
    try {
      const task = await api.createPlannerTask({
        epic_id: epicId,
        parent_id: null,
        title: title.trim(),
        description: "",
        status: "new",
        due_date: null,
        estimate_minutes: null,
      });
      if (!isCurrent()) return;
      reveal(epicId);
      setSelectedId(task.id);
      await load();
    } catch (e) {
      setError(errorMessage(e));
    }
  };
  const archiveEpic = async (epic: PlannerEpic) => {
    if (
      !(await useUi.getState().ask({
        title: "Archive epic?",
        body: "Its tasks stay linked to it and remain recoverable.",
        confirmLabel: "Archive",
      }))
    )
      return;
    try {
      if (!isCurrent()) return;
      await api.archivePlannerEpic(epic.id, epic.revision);
      await load();
    } catch (e) {
      setError(errorMessage(e));
    }
  };
  /** Archives each picked task on its own, so one stale task doesn't stop the others. */
  const archiveTasks = async (picked: PlannerTask[]) => {
    // Archiving the edited task, or a task it belongs to, closes its editor.
    const archived = picked.flatMap((task) => [task, ...descendantsFrom(hierarchy, task.id)]);
    if (archived.some((task) => task.id === selectedRef.current) && (await keepsEdits())) return;
    const failures: string[] = [];
    for (const pickedTask of picked) {
      if (!isCurrent()) return;
      // A reload while the dialog was open may have bumped the revision.
      const task = tasks.find((item) => item.id === pickedTask.id) ?? pickedTask;
      try {
        await api.archivePlannerTask(task.id, task.revision);
      } catch (reason) {
        failures.push(`${task.title}: ${errorMessage(reason)}`);
      }
    }
    if (!isCurrent()) return;
    await load();
    if (failures.length && isCurrent())
      setError(
        `${failures.length} of ${picked.length} task${picked.length === 1 ? "" : "s"} could not be archived. ${failures.join("; ")}`,
      );
  };
  /** Adds the picked tasks that aren't in the to-do list yet, in board order. */
  const addTasksToTodo = async (picked: PlannerTask[]) => {
    setTodoNotice(null);
    try {
      const listed = new Set((await api.plannerTodos()).map((todo) => todo.task_id));
      let added = 0;
      for (const task of picked) {
        if (!isCurrent()) return;
        if (listed.has(task.id)) continue;
        await api.createPlannerTodo({ title: "", task_id: task.id });
        added++;
      }
      if (!isCurrent()) return;
      const skipped = picked.length - added;
      setTodoNotice(
        `Added ${added} task${added === 1 ? "" : "s"} to your to-do list.${
          skipped ? ` ${skipped} ${skipped === 1 ? "was" : "were"} already there.` : ""
        }`,
      );
    } catch (reason) {
      if (isCurrent()) setError(errorMessage(reason));
    }
  };
  const trashEpic = async (epic: PlannerEpic) => {
    if (
      !(await useUi.getState().ask({
        title: "Delete epic?",
        body: "It will move to Deleted and remain recoverable.",
        confirmLabel: "Delete",
      }))
    )
      return;
    try {
      if (!isCurrent()) return;
      await api.trashPlannerEpic(epic.id, epic.revision);
      await load();
    } catch (e) {
      setError(errorMessage(e));
    }
  };
  const exportPlan = async (format: "json" | "csv") => {
    try {
      if (inTauri) {
        const { save } = await import("@tauri-apps/plugin-dialog"),
          path = await save({
            title: `Export planner as ${format.toUpperCase()}`,
            defaultPath: `mosaic-plan.${format}`,
            filters: [{ name: format.toUpperCase(), extensions: [format] }],
          });
        if (path && isCurrent()) await api.exportPlannerFile(format, path);
      } else {
        const content = await api.exportPlanner(format),
          url = URL.createObjectURL(new Blob([content], { type: format === "json" ? "application/json" : "text/csv" })),
          link = document.createElement("a");
        link.href = url;
        link.download = `mosaic-plan.${format}`;
        link.click();
        URL.revokeObjectURL(url);
      }
      setError(null);
    } catch (reason) {
      setError(errorMessage(reason));
    }
  };
  return (
    <div className={`workspace-page planner-board-page ${selected ? "with-editor" : ""}`}>
      <DesignSystemScope
        id={boardId}
        as="main"
        className="planner-board board-design"
        aria-label="Task board"
        aria-busy={loading}
      >
        <header className="board-header">
          <div className="board-toolbar">
            <h1 ref={boardHeading} tabIndex={-1}>
              Board
            </h1>
            <SegmentedControl<BoardLayout>
              label="Board layout"
              value={layout}
              onChange={(value) => setFilters({ layout: value })}
              options={[
                { value: "board", label: "Board" },
                { value: "timeline", label: "Timeline" },
              ]}
            />
            <div className="board-actions" role="group" aria-label="Board actions">
              {lifecycle === "active" && (
                <>
                  <Button variant="secondary" onClick={() => void createTask(null)}>
                    New task
                  </Button>
                  <Button
                    onClick={(event) => {
                      epicReturn.current = event.currentTarget;
                      setEpicEditor("new");
                    }}
                  >
                    New epic
                  </Button>
                </>
              )}
              <PlannerExportMenu label="Export" onExport={(format) => void exportPlan(format)} />
            </div>
          </div>
          <div className="board-filters" role="group" aria-label="Board filters">
            <TextField
              label="Search planner tasks"
              type="search"
              aria-label="Search planner tasks"
              placeholder="Search tasks…"
              value={search}
              onChange={(event) => setFilters({ search: event.target.value })}
            />
            <Select
              label="Filter by epic"
              value={epicFilter}
              onChange={(event) => setFilters({ epic: event.target.value })}
            >
              <option value="">All epics</option>
              {epics.map((epic) => (
                <option value={epic.id} key={epic.id}>
                  {epic.title}
                </option>
              ))}
              <option value="__unassigned">Unassigned</option>
              {!loading &&
                epicFilter &&
                epicFilter !== "__unassigned" &&
                !epics.some((epic) => epic.id === epicFilter) && (
                  <option value={epicFilter}>
                    {lifecycle === "active"
                      ? "An epic that's no longer here"
                      : (epicNames[epicFilter] ?? "An epic that isn't in this list")}
                  </option>
                )}
            </Select>
            <Select
              label="Filter by status"
              value={statusFilter}
              onChange={(event) => setFilters({ status: event.target.value as PlannerTaskStatus | "" })}
            >
              <option value="">All statuses</option>
              {PLANNER_STATUSES.map((item) => (
                <option value={item.id} key={item.id}>
                  {item.title}
                </option>
              ))}
            </Select>
            <Select
              label="Planner lifecycle view"
              title="Deleted items remain recoverable and can be restored."
              value={lifecycle}
              onChange={(event) => {
                const next = event.target.value as typeof lifecycle;
                if (!editing()) setLifecycle(next);
                else
                  void leaveEditor().then((ok) => {
                    if (ok && isCurrent()) setLifecycle(next);
                  });
              }}
            >
              <option value="active">Active</option>
              <option value="archived">Archive</option>
              <option value="trash">Deleted</option>
            </Select>
            {currentView ? (
              <Badge className="board-current-view" title="The filters match this saved view">
                <Filter size={14} aria-hidden="true" />
                <span>{currentView.name}</span>
              </Badge>
            ) : (
              <Button
                variant="secondary"
                className="board-save-view"
                disabled={!hasFilters(filters)}
                title="Save this search and these filters as a view in the Board's sidebar"
                onClick={() => void saveCurrentView()}
              >
                Save view…
              </Button>
            )}
          </div>
        </header>
        {error && (
          <Notice tone="error">
            {error}
            <Button
              ref={retryButton}
              variant="secondary"
              onClick={() => {
                retryFocus.current = true;
                void load(retryTask.current);
              }}
            >
              Retry
            </Button>
          </Notice>
        )}
        {todoNotice && (
          <Notice>
            {todoNotice}
            <Button variant="secondary" onClick={() => useUi.getState().openView("todo")}>
              Open to-do list
            </Button>
            <Button aria-label="Dismiss" onClick={() => setTodoNotice(null)}>
              Dismiss
            </Button>
          </Notice>
        )}
        {loading && !summary && (
          <p className="mds-hint" role="status">
            Loading planner…
          </p>
        )}
        {layout === "timeline" ? (
          <TimelineView
            root={root}
            epics={epics}
            tasks={tasks}
            filters={filters}
            selectedId={selectedId}
            onOpen={(id) => choose(id)}
          />
        ) : (
          <div
            ref={boardScrollRef}
            className="board-scroll"
            role="region"
            aria-label="Board lanes"
            tabIndex={0}
            onDragOverCapture={(event) => {
              if (draggedEpicId && event.dataTransfer.types.includes(EPIC_DRAG_TYPE))
                updateEpicAutoScroll(event.clientY);
              else stopEpicAutoScroll();
            }}
            onDragLeaveCapture={(event) => {
              if (!event.currentTarget.contains(event.relatedTarget as Node | null)) stopEpicAutoScroll();
            }}
            onDropCapture={stopEpicAutoScroll}
            onDragEnd={stopEpicAutoScroll}
          >
            <div className="board-grid planner-grid">
              {lanes.map((lane, laneIndex) => {
                const key = lane.id ?? "__unassigned",
                  closed = collapsed.has(key),
                  orderedEpics = [...epics].sort((a, b) => a.position - b.position),
                  epicIndex = lane.id ? orderedEpics.findIndex((item) => item.id === lane.id) : -1,
                  nextLaneId = lanes[laneIndex + 1]?.id ?? null,
                  epicInView =
                    lane.epic &&
                    (lifecycle === "active"
                      ? !lane.epic.archived_at && !lane.epic.trashed_at
                      : lifecycle === "archived"
                        ? !!lane.epic.archived_at && !lane.epic.trashed_at
                        : !!lane.epic.trashed_at);
                return (
                  <EpicLane
                    key={key}
                    title={lane.title}
                    draggable={lifecycle === "active" && !!lane.epic && !epicFilter && !epicsBusy}
                    dragging={!!draggedEpicId && draggedEpicId === lane.id}
                    dropPosition={
                      epicDropTarget === lane.id
                        ? "before"
                        : epicDropTarget === nextLaneId && draggedEpicId !== lane.id
                          ? "after"
                          : undefined
                    }
                    onDragStart={(event) => {
                      if (!lane.epic) {
                        event.preventDefault();
                        return;
                      }
                      event.dataTransfer.setData(EPIC_DRAG_TYPE, lane.epic.id);
                      event.dataTransfer.effectAllowed = "move";
                      setDraggedEpicId(lane.epic.id);
                    }}
                    onDragEnd={() => {
                      setDraggedEpicId(null);
                      setEpicDropTarget(undefined);
                    }}
                    onDragOver={(event) => {
                      if (draggedEpicId && event.dataTransfer.types.includes(EPIC_DRAG_TYPE)) {
                        event.preventDefault();
                        event.dataTransfer.dropEffect = "move";
                        const bounds = event.currentTarget.getBoundingClientRect();
                        setEpicDropTarget(event.clientY < bounds.top + bounds.height / 2 ? lane.id : nextLaneId);
                      }
                    }}
                    onDrop={(event) => {
                      const movedId = event.dataTransfer.getData(EPIC_DRAG_TYPE);
                      if (!movedId) return;
                      event.preventDefault();
                      const bounds = event.currentTarget.getBoundingClientRect(),
                        beforeId = event.clientY < bounds.top + bounds.height / 2 ? lane.id : nextLaneId;
                      void moveEpic(movedId, beforeId);
                    }}
                  >
                    <EpicHeader
                      title={lane.title}
                      count={lane.tasks.length}
                      color={lane.color ?? "var(--mds-border)"}
                      headingLevel={2}
                      expanded={!closed}
                      onExpandedChange={(expanded) =>
                        setCollapsed((current) => {
                          const next = new Set(current);
                          if (expanded) next.delete(key);
                          else next.add(key);
                          return next;
                        })
                      }
                      onCreateTask={lifecycle === "active" ? () => void createTask(lane.id) : undefined}
                      reorderDisabled={!!epicFilter || epicsBusy}
                      onMoveUp={
                        lifecycle === "active" && lane.epic && epicIndex > 0
                          ? () => void moveEpic(lane.epic!.id, orderedEpics[epicIndex - 1]?.id ?? null)
                          : undefined
                      }
                      onMoveDown={
                        lifecycle === "active" && lane.epic && epicIndex < orderedEpics.length - 1
                          ? () => void moveEpic(lane.epic!.id, orderedEpics[epicIndex + 2]?.id ?? null)
                          : undefined
                      }
                      actions={
                        epicInView ? (
                          <>
                            <Button
                              onClick={(event) => {
                                historyReturn.current = event.currentTarget;
                                setHistoryEpic(lane.epic!);
                              }}
                            >
                              History
                            </Button>
                            {lifecycle === "active" && (
                              <Button
                                onClick={(event) => {
                                  epicReturn.current = event.currentTarget;
                                  setEpicEditor(lane.epic!);
                                }}
                              >
                                Edit
                              </Button>
                            )}
                            {lifecycle === "active" && (
                              <Button
                                title={`Open “${lane.title}.canvas” with a live card for each task and an arrow for each dependency`}
                                onClick={() => void openEpicAsCanvas(lane.epic!)}
                              >
                                Open as canvas
                              </Button>
                            )}
                            {lane.epic!.trashed_at ? (
                              <Button
                                onClick={() =>
                                  void api.restorePlannerEpic(lane.epic!.id, lane.epic!.revision).then(
                                    () => load(),
                                    (e) => setError(errorMessage(e)),
                                  )
                                }
                              >
                                Restore
                              </Button>
                            ) : lane.epic!.archived_at ? (
                              <>
                                <Button
                                  onClick={() =>
                                    void api.restorePlannerEpic(lane.epic!.id, lane.epic!.revision).then(
                                      () => load(),
                                      (e) => setError(errorMessage(e)),
                                    )
                                  }
                                >
                                  Restore
                                </Button>
                                <Button onClick={() => void trashEpic(lane.epic!)}>Delete</Button>
                              </>
                            ) : (
                              <Button onClick={() => void archiveEpic(lane.epic!)}>Archive</Button>
                            )}
                          </>
                        ) : undefined
                      }
                    />
                    {!closed && (
                      <BoardGrid label={`${lane.title} tasks`}>
                        {PLANNER_STATUSES.map((status) => {
                          const target = `${key}:${status.id}`,
                            columnTasks = lane.tasks.filter((task) => task.status === status.id);
                          return (
                            <BoardColumn
                              key={status.id}
                              title={status.title}
                              label={`${lane.title}: ${status.title}`}
                              headingLevel={3}
                              count={columnTasks.length}
                              dropTarget={dropTarget === target}
                              actions={
                                lifecycle === "active" && columnTasks.length > 0 ? (
                                  <Button
                                    className="board-column-select"
                                    aria-label={`Select tasks in ${lane.title}: ${status.title}`}
                                    title="Select tasks to archive or add to your to-do list"
                                    onClick={(event) => {
                                      columnReturn.current = event.currentTarget;
                                      setColumnPick({ title: `${lane.title}: ${status.title}`, tasks: columnTasks });
                                    }}
                                  >
                                    Select…
                                  </Button>
                                ) : undefined
                              }
                              onDragOver={(event) => {
                                if (
                                  lifecycle === "active" &&
                                  draggedId &&
                                  event.dataTransfer.types.includes(DRAG_TYPE)
                                ) {
                                  event.preventDefault();
                                  event.stopPropagation();
                                  event.dataTransfer.dropEffect = "move";
                                  setDropTarget(target);
                                }
                              }}
                              onDragLeave={(event) => {
                                if (!event.currentTarget.contains(event.relatedTarget as Node | null))
                                  setDropTarget(null);
                              }}
                              onDrop={(event) => {
                                if (lifecycle !== "active" || !event.dataTransfer.types.includes(DRAG_TYPE)) return;
                                event.preventDefault();
                                event.stopPropagation();
                                const task = tasks.find((item) => item.id === event.dataTransfer.getData(DRAG_TYPE));
                                if (task) void act(task, lane.id, status.id);
                              }}
                            >
                              {columnTasks.map((task) => (
                                <TaskCard
                                  key={task.id}
                                  task={task}
                                  allTasks={tasks}
                                  hierarchy={hierarchy}
                                  busy={busy.has(task.id)}
                                  readOnly={lifecycle !== "active"}
                                  dragging={draggedId === task.id}
                                  onDragEnd={() => {
                                    setDraggedId(null);
                                    setDropTarget(null);
                                    setBoardTaskDrag(null);
                                  }}
                                  onMoveStatus={(nextStatus) => void act(task, task.epic_id, nextStatus)}
                                  selected={selectedId === task.id}
                                  onSelect={(id) => choose(id)}
                                  onToggleDone={(child) =>
                                    void act(child, child.epic_id, child.status === "done" ? "new" : "done")
                                  }
                                  onDropBefore={(target, dragged) => void dropBefore(target, dragged)}
                                  onDragStart={(event) => {
                                    event.dataTransfer.setData(DRAG_TYPE, task.id);
                                    // Moved within the Board; copied into the calendar as a work session.
                                    event.dataTransfer.effectAllowed = "copyMove";
                                    setBoardTaskDrag({
                                      label: task.title,
                                      color: epics.find((epic) => epic.id === task.epic_id)?.color ?? "var(--accent)",
                                      grabOffsetPx: Math.max(
                                        0,
                                        event.clientY - event.currentTarget.getBoundingClientRect().top,
                                      ),
                                      durationHours: sessionHours(task.estimate_minutes),
                                    });
                                    setDraggedId(task.id);
                                  }}
                                />
                              ))}
                              {!lane.tasks.some((task) => task.status === status.id) && (
                                <BoardDropIndicator
                                  active={dropTarget === target}
                                  label={dropTarget === target ? "Drop task here" : "No tasks"}
                                />
                              )}
                            </BoardColumn>
                          );
                        })}
                      </BoardGrid>
                    )}
                  </EpicLane>
                );
              })}
            </div>
          </div>
        )}
        {lifecycle === "active" && summary && !tasks.length && !loading && (
          <p className="planner-empty">No planner tasks yet. Use New task or add one inside an epic.</p>
        )}
        {lifecycle !== "active" && !tasks.length && !epics.length && !loading && (
          <p className="planner-empty">No {lifecycle === "archived" ? "archived" : "deleted"} planner items.</p>
        )}
      </DesignSystemScope>
      {selected && (
        <TaskEditor
          key={`${root}/${selected.id}`}
          task={selected}
          epics={epics}
          tasks={tasks}
          onSelect={(id) => choose(id)}
          onDraft={onDraft}
          onClose={() => {
            setSelectedId(null);
            focusTask(selected.id);
          }}
          onReload={() => void load()}
          onChanged={(task) => {
            setSelectedId(task?.id ?? null);
            if (!task) focusTask("");
            void load();
          }}
        />
      )}
      {epicEditor && (
        <EpicEditor
          key={epicEditor === "new" ? "new" : epicEditor.id}
          returnFocusRef={epicReturn}
          epic={epicEditor === "new" ? null : epicEditor}
          defaultColor={DEFAULT_EPIC_COLOR}
          onClose={() => setEpicEditor(null)}
          onDone={() => {
            setEpicEditor(null);
            void load();
          }}
        />
      )}
      {columnPick && (
        <ColumnTasksDialog
          title={`Select tasks · ${columnPick.title}`}
          tasks={columnPick.tasks}
          actions={[addToTodoAction(addTasksToTodo), archiveAction(archiveTasks)]}
          onClose={() => setColumnPick(null)}
          returnFocusRef={columnReturn}
        />
      )}
      {historyEpic && (
        <EpicHistoryDialog epic={historyEpic} onClose={() => setHistoryEpic(null)} returnFocusRef={historyReturn} />
      )}
    </div>
  );
}

function TaskCard({
  task,
  allTasks,
  hierarchy,
  busy,
  readOnly,
  dragging,
  selected,
  onSelect,
  onToggleDone,
  onDropBefore,
  onDragStart,
  onDragEnd,
  onMoveStatus,
}: {
  task: PlannerTask;
  allTasks: PlannerTask[];
  hierarchy: Map<string, PlannerTask[]>;
  busy: boolean;
  readOnly: boolean;
  dragging: boolean;
  selected: boolean;
  onSelect(id: string): void;
  onToggleDone(task: PlannerTask): void;
  onDropBefore(target: PlannerTask, dragged: PlannerTask): void;
  onDragStart(event: DragEvent): void;
  onDragEnd(): void;
  onMoveStatus(status: PlannerTaskStatus): void;
}) {
  const nested = descendantsFrom(hierarchy, task.id),
    progress = { done: nested.filter((item) => item.status === "done").length, total: nested.length },
    waiting = task.status === "done" ? [] : openBlockers(task, allTasks);
  const historical = readOnly || !!task.archived_at || !!task.trashed_at;
  /** Whether the latest mouse press opened the menu. WebKit goes on to click or drag with Control-click. */
  const menuPress = useRef(false);
  /** `item` is the card's task or one of its subtasks. */
  const showMenu = (item: PlannerTask, x: number, y: number) =>
    void showMenuWhenReady(x, y, async () => [
      { label: "Open", action: () => onSelect(item.id) },
      ...(historical ? [] : [await runWorkflowItem({ kind: "task", id: item.id, title: item.title })]),
    ]);
  const onPointerMenu = (event: MouseEvent, item: PlannerTask) => {
    event.preventDefault();
    event.stopPropagation();
    menuPress.current = true;
    showMenu(item, event.clientX, event.clientY);
  };
  const onMenuKey = (event: KeyboardEvent, item: PlannerTask) => {
    if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return;
    event.preventDefault();
    event.stopPropagation();
    const box = (event.target as HTMLElement).getBoundingClientRect();
    showMenu(item, box.left, box.bottom);
  };
  return (
    <BoardCard
      title={task.title}
      description={task.description || undefined}
      selected={selected}
      disabled={busy}
      draggable={!busy && !historical}
      dragging={dragging}
      onOpen={() => onSelect(task.id)}
      onDragStart={(event) => {
        if (menuPress.current) event.preventDefault();
        else onDragStart(event);
      }}
      onDragEnd={onDragEnd}
      onDragOver={(event) => {
        if (!historical && event.dataTransfer.types.includes(DRAG_TYPE)) {
          event.preventDefault();
          event.stopPropagation();
          event.dataTransfer.dropEffect = "move";
        }
      }}
      onDrop={(event) => {
        if (historical || !event.dataTransfer.types.includes(DRAG_TYPE)) return;
        event.preventDefault();
        event.stopPropagation();
        const dragged = allTasks.find((item) => item.id === event.dataTransfer.getData(DRAG_TYPE));
        if (dragged && dragged.id !== task.id) onDropBefore(task, dragged);
      }}
      onClick={(event) => {
        if (!(event.target as HTMLElement).closest("button,input")) onSelect(task.id);
      }}
      onMouseDownCapture={() => {
        menuPress.current = false;
      }}
      onClickCapture={(event) => {
        // A click from the keyboard has no press, and a detail of 0.
        if (!menuPress.current || !event.detail) return;
        event.preventDefault();
        event.stopPropagation();
      }}
      onContextMenu={(event) => onPointerMenu(event, task)}
      data-task-id={task.id}
      tabIndex={0}
      onKeyDown={(event) => {
        onMenuKey(event, task);
        if (event.target === event.currentTarget && (event.key === "Enter" || event.key === " ")) {
          event.preventDefault();
          onSelect(task.id);
        }
        if (
          !historical &&
          !busy &&
          event.altKey &&
          ["ArrowLeft", "ArrowRight"].includes(event.key) &&
          (event.target === event.currentTarget || (event.target as HTMLElement).closest(".mds-board-card-title"))
        ) {
          event.preventDefault();
          event.stopPropagation();
          const index = PLANNER_STATUSES.findIndex((status) => status.id === task.status);
          const next = PLANNER_STATUSES[index + (event.key === "ArrowLeft" ? -1 : 1)];
          if (next) onMoveStatus(next.id);
        }
      }}
      metadata={
        task.due_date ||
        task.estimate_minutes !== null ||
        progress.total > 0 ||
        historical ||
        task.remind_at ||
        waiting.length > 0 ||
        task.recurrence_rule ? (
          <div className="board-task-metadata">
            {waiting.length > 0 && (
              <span className="board-task-waiting" title={`Waiting on ${waiting.map((item) => item.title).join(", ")}`}>
                <Link2 size={12} aria-hidden="true" />
                Waiting on {waiting.length}
              </span>
            )}
            {task.recurrence_rule && (
              <span className="board-task-repeat" title={describeRepeat(task.recurrence_rule)}>
                <Repeat size={12} aria-hidden="true" />
                <span className="reminder-sr-only">{describeRepeat(task.recurrence_rule)}</span>
              </span>
            )}
            {task.remind_at && task.status !== "done" && !historical && <ReminderChip remindAt={task.remind_at} />}
            {task.due_date && <span>Due {task.due_date}</span>}
            {task.estimate_minutes !== null && <span>{task.estimate_minutes} min</span>}
            {progress.total > 0 && (
              <span>
                {progress.done}/{progress.total} subtasks
              </span>
            )}
            {task.trashed_at ? <span>Deleted</span> : historical && <span>Archived</span>}
          </div>
        ) : undefined
      }
    >
      {nested.length > 0 && (
        <ul className="planner-subtasks">
          {nested.map((child) => (
            <li
              key={child.id}
              style={{ paddingLeft: Math.max(0, child.parent_id === task.id ? 0 : 12) }}
              onContextMenu={(event) => onPointerMenu(event, child)}
              onKeyDown={(event) => onMenuKey(event, child)}
            >
              <input
                type="checkbox"
                checked={child.status === "done"}
                disabled={busy || historical}
                aria-label={`Mark ${child.title} ${child.status === "done" ? "not done" : "done"}`}
                onChange={() => onToggleDone(child)}
              />
              <Button data-task-id={child.id} onClick={() => onSelect(child.id)}>
                {child.title}
              </Button>
            </li>
          ))}
        </ul>
      )}
    </BoardCard>
  );
}
