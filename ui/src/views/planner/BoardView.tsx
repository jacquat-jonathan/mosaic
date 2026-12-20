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
import { Badge, Button, MenuButton, Notice, SegmentedControl, Select, TextField } from "../../design-system/components";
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
import { runWorkflowItem } from "../../state/runOn";
import { showMenuWhenReady, useUi } from "../../state/ui";
import { useVault } from "../../state/vault";
import { activeView, hasFilters, useBoardViews, type BoardLayout } from "../../state/boardViews";
import { openEpicAsCanvas } from "../../state/epicCanvas";
import { TimelineView } from "./TimelineView";
import { TaskEditor, type TaskDraft } from "./TaskEditor";
import { ReminderChip } from "./ReminderPicker";
import { EpicEditor, EpicHistoryDialog } from "./EpicEditor";
import { addToTodoAction, archiveAction, ColumnTasksDialog } from "./ColumnTasksDialog";
import { loadCollapsedLanes, saveCollapsedLanes } from "./boardCollapse";
import { useBoardDrag } from "./useBoardDrag";
import { useBoardDraftGuard } from "./useBoardDraftGuard";
import { useEpicAutoScroll } from "./useEpicAutoScroll";
import { isoDay, sessionHours } from "./calendarModel";
import { BOARD_TASK_DRAG, setBoardTaskDrag } from "./taskDrag";
import { announce, usePlannerAnnouncer } from "./plannerAnnouncer";
import { ScheduleTaskDialog } from "./ScheduleTaskDialog";
import { useBoardKeyboard, type BoardMove } from "./useBoardKeyboard";
import { describeRepeat } from "./taskRepeat";
import { BoardColumnLimit } from "./BoardColumnLimit";
import { ColumnLimitDialog } from "./ColumnLimitDialog";
import { boardColumnCounts, limitedColumnName, overLimitNote, type ColumnLimits } from "./boardLimits";
import {
  boardSlices,
  descendantsFrom,
  dropPlan,
  filterLanes,
  openBlockers,
  openSubtaskCount,
  PLANNER_STATUSES,
  reorderEpics,
  statusMovePlan,
  swimlanes,
  taskChildren,
  statusTitle,
} from "./plannerModel";
import { t, tc, tn } from "../../i18n";

/** A lane's key for the keyboard: its epic's id, or one name for the lane without an epic. */
const laneKey = (id: string | null) => id ?? "__unassigned";

const DRAG_TYPE = BOARD_TASK_DRAG;
const EPIC_DRAG_TYPE = "application/x-mosaic-planner-epic";
const DEFAULT_EPIC_COLOR = "#6477d4";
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
    [scheduling, setScheduling] = useState<PlannerTask | null>(null),
    [scheduledNotice, setScheduledNotice] = useState<string | null>(null),
    [columnPick, setColumnPick] = useState<{ title: string; tasks: PlannerTask[] } | null>(null),
    [limits, setLimits] = useState<ColumnLimits>({}),
    [limitDialog, setLimitDialog] = useState<PlannerTaskStatus | null>(null),
    [epicEditor, setEpicEditor] = useState<PlannerEpic | "new" | null>(null);
  const {
    draggedId,
    setDraggedId,
    draggedEpicId,
    setDraggedEpicId,
    epicDropTarget,
    setEpicDropTarget,
    dropTarget,
    setDropTarget,
    endDrag,
  } = useBoardDrag();
  const [epicsBusy, setEpicsBusy] = useState(false),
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
      .askText({ title: t("Save view"), value: "", placeholder: t("View name, e.g. Blocked this sprint") });
    if (!name?.trim()) return;
    const view = useBoardViews.getState().save(name);
    if (view) {
      useUi.setState({ destination: "board", leftSidebar: true });
      useUi
        .getState()
        .showMessage({ text: t("Saved “{name}”. It's in the Board's sidebar.", { name: view.name }), tone: "info" });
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
  useBoardDraftGuard(drafting, draft);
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
  usePlannerAnnouncer();
  const epicReturn = useRef<HTMLElement | null>(null),
    scheduleReturn = useRef<HTMLElement | null>(null),
    historyReturn = useRef<HTMLElement | null>(null),
    columnReturn = useRef<HTMLElement | null>(null),
    limitReturn = useRef<HTMLElement | null>(null);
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
  const boardScrollRef = useRef<HTMLDivElement>(null);
  const { updateEpicAutoScroll, stopEpicAutoScroll } = useEpicAutoScroll(boardScrollRef);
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
          [rawEpics, rawTasks, columns] = await Promise.all([
            api.plannerEpics(historical, trashed),
            api.plannerTasks(historical, trashed),
            api.plannerBoardColumns(),
          ]),
          { epics: nextEpics, tasks: nextTasks } = boardSlices(rawEpics, rawTasks, lifecycle);
        if (!valid()) return;
        reloads.current?.applied(nextSummary.revision);
        setSummary(nextSummary);
        setEpics(nextEpics);
        setTasks(nextTasks);
        setLimits(
          Object.fromEntries(columns.flatMap((column) => (column.limit ? [[column.status, column.limit]] : []))),
        );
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
  const tasksById = useMemo(() => new Map(tasks.map((task) => [task.id, task])), [tasks]);
  const lanes = useMemo(() => filterLanes(allLanes, hierarchy, filters), [allLanes, hierarchy, filters]);
  /** Each status's cards on the whole Board, for its limit: every lane, whatever the filters show. */
  const columnCounts = useMemo(() => boardColumnCounts(allLanes), [allLanes]);
  /** The archive and Deleted views have no limits: only the active Board's columns hold work. */
  const limitOf = (status: PlannerTaskStatus) => (lifecycle === "active" ? limits[status] : undefined);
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
    if (!isCurrent()) return null;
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
  /**
   * Moves a task, completing or reopening it as its new column asks. True once it is done. A move
   * made from the keyboard is `quiet`: the focus stays on the card instead of going to its editor.
   */
  const act = async (
    task: PlannerTask,
    epicId: string | null,
    status: PlannerTaskStatus,
    requestedPosition?: number,
    beforeId?: string,
    quiet = false,
  ): Promise<boolean> => {
    if (!isCurrent() || busy.has(task.id) || task.archived_at) return false;
    // Moving the edited task gives it a new revision, which resets its editor.
    if (task.id === selectedRef.current && (await keepsEdits())) {
      endDrag();
      return false;
    }
    if (!isCurrent()) return false;
    setTaskBusy(task.id, true);
    setError(null);
    try {
      let current = task;
      const position = statusMovePlan(tasks, task, epicId, status, requestedPosition);
      if (current.status === "done" && status !== "done")
        current = await api.reopenPlannerTask(current.id, current.revision);
      if (!mounted.current || root !== useVault.getState().vault?.root) return false;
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
      if (!mounted.current || root !== useVault.getState().vault?.root) return false;
      if (status === "done" && current.status !== "done") {
        const open = openSubtaskCount(tasks, current.id) > 0;
        if (
          open &&
          !(await useUi.getState().ask({
            title: t("Complete task with unfinished subtasks?"),
            body: t("The subtasks will remain incomplete."),
            confirmLabel: t("Complete task"),
          }))
        )
          return false;
        if (!mounted.current || root !== useVault.getState().vault?.root) return false;
        const policy = await futurePolicy(current.id);
        if (!policy || !mounted.current || root !== useVault.getState().vault?.root) return false;
        current = await api.completePlannerTask(current.id, current.revision, open, policy);
      }
      // The editor stays on a task with unsaved edits.
      if (!quiet && !editing()) setSelectedId(current.id);
      await load();
      return true;
    } catch (e) {
      setError(errorMessage(e));
      return false;
    } finally {
      setTaskBusy(task.id, false);
      setDraggedId(null);
      setDropTarget(null);
    }
  };
  /** Puts `dragged` just before `target`, in its column. True once it is done. */
  const dropBefore = async (target: PlannerTask, dragged: PlannerTask, quiet = false): Promise<boolean> => {
    if (!isCurrent() || busy.has(dragged.id) || dragged.archived_at) return false;
    const { position, shifted } = dropPlan(tasks, target, dragged);
    // Moving or renumbering the edited task gives it a new revision, which resets its editor. Asked before
    // anything is written, so Cancel leaves the column as it was.
    if ([dragged, ...shifted].some((item) => item.id === selectedRef.current) && (await keepsEdits())) {
      endDrag();
      return false;
    }
    // The core places the task and renumbers the column in one step, unless the drop completes it.
    if (target.status !== "done" || dragged.status === "done")
      return act(dragged, target.epic_id, target.status, undefined, target.id, quiet);
    try {
      for (const item of shifted) {
        if (!isCurrent()) return false;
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
      return false;
    }
    return act(dragged, target.epic_id, target.status, position, undefined, quiet);
  };
  // The keyboard: what the Board shows, as ids, and how to carry out a move with the code a drop runs.
  const order = useMemo(
    () => ({
      lanes: lanes.map((lane) => laneKey(lane.id)),
      statuses: PLANNER_STATUSES.map((status) => status.id),
      columns: lanes
        .filter((lane) => !collapsed.has(laneKey(lane.id)))
        .flatMap((lane) =>
          PLANNER_STATUSES.map((status) => ({
            lane: laneKey(lane.id),
            status: status.id,
            ids: lane.tasks.filter((task) => task.status === status.id).map((task) => task.id),
          })),
        ),
    }),
    [lanes, collapsed],
  );
  const cardElement = (id: string) => {
    for (const card of document.getElementById(boardId)?.querySelectorAll<HTMLElement>("article[data-task-id]") ?? [])
      if (card.dataset.taskId === id) return card;
    return null;
  };
  const moveByKey = async (intent: BoardMove<PlannerTaskStatus>): Promise<boolean> => {
    const task = tasks.find((item) => item.id === intent.id);
    if (!task) return false;
    if (intent.kind === "status") return act(task, task.epic_id, intent.status, undefined, undefined, true);
    if (intent.kind === "lane") {
      const lane = lanes.find((item) => laneKey(item.id) === intent.lane);
      if (!lane) return false;
      // The card stays in sight: a closed lane opens for it.
      setCollapsed((current) => {
        if (!current.has(intent.lane)) return current;
        const next = new Set(current);
        next.delete(intent.lane);
        return next;
      });
      return act(task, lane.id, task.status, undefined, undefined, true);
    }
    const before = tasks.find((item) => item.id === intent.before);
    return before
      ? dropBefore(before, task, true)
      : // Last in its column: a drop can't say that, so the position after its last sibling does.
        act(task, task.epic_id, task.status, statusMovePlan(tasks, task, task.epic_id, task.status), undefined, true);
  };
  const boardElement = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    boardElement.current = document.getElementById(boardId);
  }, [boardId]);
  const keyboard = useBoardKeyboard<PlannerTaskStatus>({
    root: boardElement,
    order,
    refusal:
      lifecycle === "active" ? null : tc("why a card can't be moved", "archived and deleted tasks can't be moved."),
    cardElement,
    move: moveByKey,
    cardTitle: (id) => tasks.find((item) => item.id === id)?.title ?? t("The task"),
    statusTitle: (status) => statusTitle(status),
    laneTitle: (lane) => lanes.find((item) => laneKey(item.id) === lane)?.title ?? tc("lane", "another epic"),
    note: (intent) => {
      const task = tasks.find((item) => item.id === intent.id);
      if (intent.kind !== "status" || !task || task.status === intent.status) return "";
      const title = statusTitle(intent.status);
      return overLimitNote(title, columnCounts[intent.status], limitOf(intent.status));
    },
  });
  const schedule = (task: PlannerTask, from: HTMLElement | null) => {
    scheduleReturn.current = from;
    setScheduledNotice(null);
    setScheduling(task);
  };
  const createTask = async (epicId: string | null) => {
    if ((await keepsEdits()) || !isCurrent()) return;
    const epicTitle = epics.find((item) => item.id === epicId)?.title;
    const title = await useUi.getState().askText({
      title: epicTitle ? t("New task in {epicTitle}", { epicTitle }) : t("New task"),
      value: "",
      placeholder: t("What needs doing?"),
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
        title: t("Archive epic?"),
        body: t("Its tasks stay linked to it and remain recoverable."),
        confirmLabel: t("Archive"),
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
        tn(
          picked.length,
          "{failed} of {count} task could not be archived. {list}",
          "{failed} of {count} tasks could not be archived. {list}",
          { failed: failures.length, list: failures.join("; ") },
        ),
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
        tn(added, "Added {count} task to your to-do list.", "Added {count} tasks to your to-do list.") +
          (skipped ? ` ${tn(skipped, "{count} was already there.", "{count} were already there.")}` : ""),
      );
    } catch (reason) {
      if (isCurrent()) setError(errorMessage(reason));
    }
  };
  const trashEpic = async (epic: PlannerEpic) => {
    if (
      !(await useUi.getState().ask({
        title: t("Delete epic?"),
        body: t("It will move to Deleted and remain recoverable."),
        confirmLabel: t("Delete"),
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
            title: t("Export planner as {format}", { format: format.toUpperCase() }),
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
        aria-label={t("Task board")}
        aria-busy={loading}
      >
        <header className="board-header">
          <div className="board-toolbar">
            <h1 ref={boardHeading} tabIndex={-1}>
              {t("Board")}
            </h1>
            <SegmentedControl<BoardLayout>
              label={t("Board layout")}
              value={layout}
              onChange={(value) => setFilters({ layout: value })}
              options={[
                { value: "board", label: t("Board") },
                { value: "timeline", label: t("Timeline") },
              ]}
            />
            <div className="board-actions" role="group" aria-label={t("Board actions")}>
              {lifecycle === "active" && (
                <>
                  <Button variant="secondary" onClick={() => void createTask(null)}>
                    {t("New task")}
                  </Button>
                  <Button
                    onClick={(event) => {
                      epicReturn.current = event.currentTarget;
                      setEpicEditor("new");
                    }}
                  >
                    {t("New epic")}
                  </Button>
                </>
              )}
              <PlannerExportMenu label={t("Export")} onExport={(format) => void exportPlan(format)} />
            </div>
          </div>
          <div className="board-filters" role="group" aria-label={t("Board filters")}>
            <TextField
              label={t("Search planner tasks")}
              type="search"
              aria-label={t("Search planner tasks")}
              placeholder={t("Search tasks…")}
              value={search}
              onChange={(event) => setFilters({ search: event.target.value })}
            />
            <Select
              label={t("Filter by epic")}
              value={epicFilter}
              onChange={(event) => setFilters({ epic: event.target.value })}
            >
              <option value="">{t("All epics")}</option>
              {epics.map((epic) => (
                <option value={epic.id} key={epic.id}>
                  {epic.title}
                </option>
              ))}
              <option value="__unassigned">{t("Unassigned")}</option>
              {!loading &&
                epicFilter &&
                epicFilter !== "__unassigned" &&
                !epics.some((epic) => epic.id === epicFilter) && (
                  <option value={epicFilter}>
                    {lifecycle === "active"
                      ? t("An epic that's no longer here")
                      : (epicNames[epicFilter] ?? t("An epic that isn't in this list"))}
                  </option>
                )}
            </Select>
            <Select
              label={t("Filter by status")}
              value={statusFilter}
              onChange={(event) => setFilters({ status: event.target.value as PlannerTaskStatus | "" })}
            >
              <option value="">{t("All statuses")}</option>
              {PLANNER_STATUSES.map((item) => (
                <option value={item.id} key={item.id}>
                  {t(item.title)}
                </option>
              ))}
            </Select>
            <Select
              label={t("Planner lifecycle view")}
              title={t("Deleted items remain recoverable and can be restored.")}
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
              <option value="active">{t("Active")}</option>
              <option value="archived">{tc("board filter: archived tasks", "Archive")}</option>
              <option value="trash">{tc("board filter: deleted tasks", "Deleted")}</option>
            </Select>
            {currentView ? (
              <Badge className="board-current-view" title={t("The filters match this saved view")}>
                <Filter size={14} aria-hidden="true" />
                <span>{currentView.name}</span>
              </Badge>
            ) : (
              <Button
                variant="secondary"
                className="board-save-view"
                disabled={!hasFilters(filters)}
                title={t("Save this search and these filters as a view in the Board's sidebar")}
                onClick={() => void saveCurrentView()}
              >
                {t("Save view…")}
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
              {t("Retry")}
            </Button>
          </Notice>
        )}
        {todoNotice && (
          <Notice>
            {todoNotice}
            <Button variant="secondary" onClick={() => useUi.getState().openView("todo")}>
              {t("Open to-do list")}
            </Button>
            <Button aria-label={t("Dismiss")} onClick={() => setTodoNotice(null)}>
              {t("Dismiss")}
            </Button>
          </Notice>
        )}
        {scheduledNotice && (
          <Notice>
            {scheduledNotice}
            <Button variant="secondary" onClick={() => useUi.getState().openView("calendar")}>
              {t("Open calendar")}
            </Button>
            <Button aria-label={t("Dismiss")} onClick={() => setScheduledNotice(null)}>
              {t("Dismiss")}
            </Button>
          </Notice>
        )}
        {loading && !summary && (
          <p className="mds-hint" role="status">
            {t("Loading planner…")}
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
          // biome-ignore lint/a11y/noNoninteractiveElementInteractions: a11y baseline
          <div
            ref={boardScrollRef}
            className="board-scroll"
            role="region"
            aria-label={t("Board lanes")}
            // biome-ignore lint/a11y/noNoninteractiveTabindex: a11y baseline
            tabIndex={0}
            onDragOverCapture={(event) => {
              // A card dragged to the edge scrolls too: a long column's far end is reached without dropping first.
              if (
                (draggedEpicId && event.dataTransfer.types.includes(EPIC_DRAG_TYPE)) ||
                (draggedId && event.dataTransfer.types.includes(DRAG_TYPE))
              )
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
                              {t("History")}
                            </Button>
                            {lifecycle === "active" && (
                              <Button
                                onClick={(event) => {
                                  epicReturn.current = event.currentTarget;
                                  setEpicEditor(lane.epic!);
                                }}
                              >
                                {t("Edit")}
                              </Button>
                            )}
                            {lifecycle === "active" && (
                              <Button
                                title={t(
                                  "Open “{title}.canvas” with a live card for each task and an arrow for each dependency",
                                  { title: lane.title },
                                )}
                                onClick={() => void openEpicAsCanvas(lane.epic!)}
                              >
                                {t("Open as canvas")}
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
                                {t("Restore")}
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
                                  {t("Restore")}
                                </Button>
                                <Button onClick={() => void trashEpic(lane.epic!)}>{t("Delete")}</Button>
                              </>
                            ) : (
                              <Button onClick={() => void archiveEpic(lane.epic!)}>{t("Archive")}</Button>
                            )}
                          </>
                        ) : undefined
                      }
                    />
                    {!closed && (
                      <BoardGrid label={t("{title} tasks", { title: lane.title })}>
                        {PLANNER_STATUSES.map((status) => {
                          const title = t(status.title),
                            target = `${key}:${status.id}`,
                            columnTasks = lane.tasks.filter((task) => task.status === status.id),
                            limit = limitOf(status.id),
                            onBoard = columnCounts[status.id];
                          return (
                            <BoardColumn
                              key={status.id}
                              title={title}
                              label={`${lane.title}: ${
                                limit === undefined ? title : limitedColumnName(title, onBoard, limit)
                              }`}
                              headingLevel={3}
                              count={columnTasks.length}
                              countBadge={
                                limit === undefined ? undefined : <BoardColumnLimit count={onBoard} limit={limit} />
                              }
                              dropTarget={dropTarget === target}
                              actions={
                                lifecycle === "active" ? (
                                  <>
                                    {columnTasks.length > 0 && (
                                      <Button
                                        className="board-column-select"
                                        aria-label={t("Select tasks in {title}: {title2}", {
                                          title: lane.title,
                                          title2: title,
                                        })}
                                        title={t("Select tasks to archive or add to your to-do list")}
                                        onClick={(event) => {
                                          columnReturn.current = event.currentTarget;
                                          setColumnPick({
                                            title: `${lane.title}: ${title}`,
                                            tasks: columnTasks,
                                          });
                                        }}
                                      >
                                        {t("Select…")}
                                      </Button>
                                    )}
                                    <ColumnMenu
                                      name={`${lane.title}: ${title}`}
                                      onSetLimit={() => {
                                        limitReturn.current = document.activeElement as HTMLElement | null;
                                        setLimitDialog(status.id);
                                      }}
                                    />
                                  </>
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
                              {columnTasks.map((task, index) => (
                                <TaskCard
                                  key={task.id}
                                  task={task}
                                  position={index + 1}
                                  of={columnTasks.length}
                                  tasksById={tasksById}
                                  hierarchy={hierarchy}
                                  busy={busy.has(task.id)}
                                  readOnly={lifecycle !== "active"}
                                  dragging={draggedId === task.id}
                                  onDragEnd={() => {
                                    setDraggedId(null);
                                    setDropTarget(null);
                                    setBoardTaskDrag(null);
                                  }}
                                  tabStop={keyboard.isTabStop(task.id)}
                                  onCardFocus={() => keyboard.onCardFocus(task.id)}
                                  onCardKey={(event) => keyboard.onCardKeyDown(event, task.id, busy.has(task.id))}
                                  onSchedule={schedule}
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
                                  label={dropTarget === target ? t("Drop task here") : t("No tasks")}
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
          <p className="planner-empty">{t("No planner tasks yet. Use New task or add one inside an epic.")}</p>
        )}
        {lifecycle !== "active" && !tasks.length && !epics.length && !loading && (
          <p className="planner-empty">
            {lifecycle === "archived" ? t("No archived planner items.") : t("No deleted planner items.")}
          </p>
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
          title={t("Select tasks · {title}", { title: columnPick.title })}
          tasks={columnPick.tasks}
          actions={[addToTodoAction(addTasksToTodo), archiveAction(archiveTasks)]}
          onClose={() => setColumnPick(null)}
          returnFocusRef={columnReturn}
        />
      )}
      {limitDialog && (
        <ColumnLimitDialog
          key={limitDialog}
          status={limitDialog}
          title={statusTitle(limitDialog)}
          limit={limits[limitDialog]}
          count={columnCounts[limitDialog]}
          returnFocusRef={limitReturn}
          onClose={() => setLimitDialog(null)}
          onSaved={(limit) => {
            const title = statusTitle(limitDialog);
            setLimits((current) => ({ ...current, [limitDialog]: limit ?? undefined }));
            setLimitDialog(null);
            void load();
            // Said once the dialog has closed: while it is open, the rest of the page is silent.
            setTimeout(
              () =>
                announce(
                  limit === null
                    ? t("Removed the limit on {title}.", { title })
                    : t("{title} is limited to {limit}.", { title, limit }),
                ),
              0,
            );
          }}
        />
      )}
      {historyEpic && (
        <EpicHistoryDialog epic={historyEpic} onClose={() => setHistoryEpic(null)} returnFocusRef={historyReturn} />
      )}
      {scheduling && (
        <ScheduleTaskDialog
          key={scheduling.id}
          task={scheduling}
          returnFocusRef={scheduleReturn}
          onClose={() => setScheduling(null)}
          onScheduled={(when) => {
            const said = t("Scheduled “{title}” for {when}.", { title: scheduling.title, when });
            setScheduling(null);
            setScheduledNotice(said);
            // Said once the dialog has closed: while it is open, the rest of the page is silent.
            setTimeout(() => announce(said), 0);
          }}
        />
      )}
    </div>
  );
}

/** A column's menu: "Set limit…" for the column's work-in-progress limit. */
function ColumnMenu({ name, onSetLimit }: { name: string; onSetLimit(): void }) {
  return (
    <span className="board-column-menu">
      <MenuButton
        label={t("More")}
        ariaLabel={t("More for {name}", { name })}
        items={[{ id: "limit", label: t("Set limit…"), onSelect: onSetLimit }]}
      />
    </span>
  );
}

function TaskCard({
  task,
  position,
  of,
  tasksById,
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
  tabStop,
  onCardFocus,
  onCardKey,
  onSchedule,
}: {
  task: PlannerTask;
  /** The card's place in its column, from 1, and the column's number of cards: said with the card. */
  position: number;
  of: number;
  /** Every task on the Board, by id: a card's blockers and a dropped card are looked up in it. */
  tasksById: ReadonlyMap<string, PlannerTask>;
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
  /** Tab stops on this card: one card per column does, and the arrow keys reach the others. */
  tabStop: boolean;
  onCardFocus(): void;
  /** The Board's keys: arrows between cards, Alt+arrows to move this one. True when the key was used. */
  onCardKey(event: KeyboardEvent<HTMLElement>): boolean;
  /** "Schedule…": a work session for the task, as dragging it into the calendar makes. */
  onSchedule(task: PlannerTask, from: HTMLElement | null): void;
}) {
  const nested = descendantsFrom(hierarchy, task.id),
    progress = { done: nested.filter((item) => item.status === "done").length, total: nested.length },
    waiting = task.status === "done" ? [] : openBlockers(task, tasksById);
  const historical = readOnly || !!task.archived_at || !!task.trashed_at;
  /** Whether the latest mouse press opened the menu. WebKit goes on to click or drag with Control-click. */
  const menuPress = useRef(false);
  const card = useRef<HTMLElement | null>(null);
  /** `item` is the card's task or one of its subtasks. */
  const showMenu = (item: PlannerTask, x: number, y: number) =>
    void showMenuWhenReady(x, y, async () => [
      { label: t("Open"), action: () => onSelect(item.id) },
      ...(historical
        ? []
        : [
            {
              label: t("Schedule…"),
              shortcut: item.id === task.id ? "S" : undefined,
              disabled: item.status === "done",
              action: () => onSchedule(item, card.current),
            },
            await runWorkflowItem({ kind: "task", id: item.id, title: item.title }),
          ]),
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
        const dragged = tasksById.get(event.dataTransfer.getData(DRAG_TYPE));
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
      aria-posinset={position}
      aria-setsize={of}
      ref={card}
      tabIndex={tabStop ? 0 : -1}
      titleTabIndex={-1}
      aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown Alt+ArrowLeft Alt+ArrowRight Alt+Shift+ArrowUp Alt+Shift+ArrowDown S"
      onFocus={onCardFocus}
      onKeyDown={(event) => {
        onMenuKey(event, task);
        const onCard = event.target === event.currentTarget;
        if (onCard && (event.key === "Enter" || event.key === " ")) {
          event.preventDefault();
          onSelect(task.id);
        }
        // The card's own keys, also from its title; a subtask's checkbox and button keep theirs.
        if (!onCard && !(event.target as HTMLElement).closest(".mds-board-card-title")) return;
        if (onCardKey(event)) return;
        if (
          !historical &&
          !busy &&
          (event.key === "s" || event.key === "S") &&
          !event.altKey &&
          !event.metaKey &&
          !event.ctrlKey
        ) {
          event.preventDefault();
          onSchedule(task, event.currentTarget);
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
              <span
                className="board-task-waiting"
                title={t("Waiting on {list}", { list: waiting.map((item) => item.title).join(", ") })}
              >
                <Link2 size={12} aria-hidden="true" />
                {t("Waiting on {count}", { count: waiting.length })}
              </span>
            )}
            {task.recurrence_rule && (
              <span className="board-task-repeat" title={describeRepeat(task.recurrence_rule)}>
                <Repeat size={12} aria-hidden="true" />
                <span className="reminder-sr-only">{describeRepeat(task.recurrence_rule)}</span>
              </span>
            )}
            {task.remind_at && task.status !== "done" && !historical && <ReminderChip remindAt={task.remind_at} />}
            {task.due_date && <span>{t("Due {due_date}", { due_date: task.due_date })}</span>}
            {task.estimate_minutes !== null && (
              <span>{t("{estimate_minutes} min", { estimate_minutes: task.estimate_minutes })}</span>
            )}
            {progress.total > 0 && (
              <span>{t("{done}/{total} subtasks", { done: progress.done, total: progress.total })}</span>
            )}
            {task.trashed_at ? (
              <span>{tc("task state", "Deleted")}</span>
            ) : (
              historical && <span>{tc("task state", "Archived")}</span>
            )}
          </div>
        ) : undefined
      }
    >
      {nested.length > 0 && (
        <ul className="planner-subtasks">
          {nested.map((child) => (
            // biome-ignore lint/a11y/noNoninteractiveElementInteractions: a11y baseline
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
                tabIndex={tabStop ? 0 : -1}
                aria-label={
                  child.status === "done"
                    ? t("Mark {title} not done", { title: child.title })
                    : t("Mark {title} done", { title: child.title })
                }
                onChange={() => onToggleDone(child)}
              />
              <Button data-task-id={child.id} tabIndex={tabStop ? 0 : -1} onClick={() => onSelect(child.id)}>
                {child.title}
              </Button>
            </li>
          ))}
        </ul>
      )}
    </BoardCard>
  );
}
