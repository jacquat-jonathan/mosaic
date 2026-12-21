import { useCallback, useEffect, useRef } from "react";
import type { Connection, Edge, ReactFlowInstance } from "@xyflow/react";
import { KanbanSquare } from "lucide-react";
import { useVault } from "../../state/vault";
import { useUi, type MenuItem } from "../../state/ui";
import { api } from "../../ipc/api";
import { errorMessage, type PlannerEpic, type PlannerTask } from "../../ipc/types";
import { vaultOperation } from "../../state/vaultSession";
import { statusTitle } from "../../views/planner/plannerModel";
import { takeEpicCanvasRequest, useEpicCanvasRequests } from "../../state/epicCanvas";
import { newId, type CanvasEdge, type CanvasNode } from "./jsonCanvas";
import { loadBoardTasks, useBoardTasks } from "./taskCards";
import { cardTaskFields, readingOrder } from "./cardTasks";
import { mergeEpic } from "./epicMerge";
import {
  FIT_PADDING,
  growsToFit,
  parseHandle,
  taskPair,
  toFlowEdge,
  type FlowNode,
  type TaskPair,
} from "./canvasModel";
import type { CanvasState, EditDoc } from "./canvasState";
import { t, tn } from "../../i18n";

/**
 * Board tasks on the canvas: an epic opened as a canvas, task cards made from cards or picked from
 * the Board, the notice's tasks moved to the Board's trash, and arrows between task cards as
 * dependencies on the Board.
 */
export function useCanvasTasks(
  s: CanvasState,
  path: string,
  flow: ReactFlowInstance<FlowNode, Edge>,
  {
    editDoc,
    addNode,
    viewCentre,
  }: {
    editDoc: EditDoc;
    addNode: (partial: Partial<CanvasNode> & Pick<CanvasNode, "type">, at?: { x: number; y: number }) => string;
    viewCentre: () => { x: number; y: number };
  },
) {
  // "Open as canvas" on an epic (state/epicCanvas.ts): the epic's missing task cards and arrows, added
  // as one ⌘Z step, also when this canvas was already open.
  const epicRequest = useEpicCanvasRequests((state) => state.requests[path]);
  useEffect(() => {
    if (!epicRequest) return;
    const request = takeEpicCanvasRequest(path);
    if (!request) return;
    let cards = 0,
      arrows = 0;
    // Nothing is selected after: a canvas full of selected cards looks busy.
    s.editDocRef.current((doc) => {
      const merge = mergeEpic(doc, request.tasks);
      cards = merge.cards.length;
      arrows = merge.arrows.length;
      return merge.doc;
    }, new Set());
    useUi.getState().showMessage({
      text:
        cards || arrows
          ? cards && arrows
            ? t("Added {cards} and {arrows} from “{epicTitle}”.", {
                // Translator: in “Added {cards} and {arrows} from “{epicTitle}”.”
                cards: tn(cards, "{count} task card", "{count} task cards"),
                // Translator: in “Added {cards} and {arrows} from “{epicTitle}”.”
                arrows: tn(arrows, "{count} arrow", "{count} arrows"),
                epicTitle: request.epicTitle,
              })
            : cards
              ? tn(
                  cards,
                  "Added {count} task card from “{epicTitle}”.",
                  "Added {count} task cards from “{epicTitle}”.",
                  {
                    epicTitle: request.epicTitle,
                  },
                )
              : tn(arrows, "Added {count} arrow from “{epicTitle}”.", "Added {count} arrows from “{epicTitle}”.", {
                  epicTitle: request.epicTitle,
                })
          : request.tasks.length
            ? t("Every task of “{epicTitle}” is on this canvas already.", { epicTitle: request.epicTitle })
            : t("“{epicTitle}” has no tasks yet.", { epicTitle: request.epicTitle }),
      tone: "info",
    });
    if (cards)
      requestAnimationFrame(
        () =>
          void flow.fitView({
            padding: FIT_PADDING,
            duration: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? 0 : 200,
          }),
      );
  }, [epicRequest, path, flow, s.editDocRef]);
  /**
   * Makes a Board task of each of the cards `ids` that holds text (its first line is the title, the
   * rest the description), in reading order, in the epic picked; each card then follows its task.
   */
  const makeBoardTasks = async (ids: string[]) => {
    const current = vaultOperation();
    const wanted = new Set(ids);
    const cards = s.docRef.current.nodes.filter(
      (n) => wanted.has(n.id) && growsToFit(n) && cardTaskFields(n.text ?? ""),
    );
    if (!cards.length) return;
    let epics: PlannerEpic[];
    try {
      epics = await api.plannerEpics(false, false);
    } catch (e) {
      if (current())
        useUi
          .getState()
          .showMessage({ text: t("Couldn't read the Board: {error}", { error: errorMessage(e) }), tone: "error" });
      return;
    }
    if (!current() || !s.open.current) return;
    const create = async (epicId: string | null) => {
      const made = new Map<string, { task: string; text: string | undefined; title: string }>();
      let failure: unknown = null;
      // One at a time, in reading order, so the Board lists them as they read on the canvas.
      for (const card of readingOrder(cards)) {
        const fields = cardTaskFields(card.text ?? "");
        if (!fields) continue;
        try {
          const task = await api.createPlannerTask({
            epic_id: epicId,
            parent_id: null,
            title: fields.title,
            description: fields.description,
            status: "new",
            due_date: null,
            estimate_minutes: null,
          });
          made.set(card.id, { task: task.id, text: card.text, title: task.title });
          s.madeTasks.current.add(task.id);
        } catch (e) {
          failure = e;
          break;
        }
        if (!current()) return;
      }
      if (!current()) return;
      const root = useVault.getState().vault?.root;
      if (root && made.size) void loadBoardTasks(root);
      const tasks = tn(made.size, "1 task", "{count} tasks");
      if (!s.open.current) {
        if (made.size)
          useUi.getState().showMessage({ text: t("Created {tasks} on the Board", { tasks }), tone: "info" });
        return;
      }
      // Each card that still holds the text it was made from becomes a task card: one ⌘Z step.
      if (made.size)
        editDoc((doc) => ({
          ...doc,
          nodes: doc.nodes.map((n) => {
            const m = made.get(n.id);
            if (!m || n.text !== m.text) return n;
            const {
              shape: _shape,
              icon: _icon,
              textSize: _size,
              textAlign: _align,
              verticalAlign: _valign,
              aiNote: _note,
              ...rest
            } = n;
            s.grownRef.current.delete(n.id);
            return {
              ...rest,
              text: m.title,
              task: m.task,
              width: Math.max(200, n.width),
              height: Math.max(110, n.height),
            };
          }),
        }));
      useUi.getState().showMessage(
        failure
          ? {
              text: t("Created {tasks}, then couldn't create the next one: {error}", {
                tasks,
                error: errorMessage(failure),
              }),
              tone: "error",
            }
          : { text: t("Created {tasks} on the Board", { tasks }), tone: "info" },
      );
    };
    if (!epics.length) {
      void create(null);
      return;
    }
    useUi.getState().openPicker({
      title: cards.length === 1 ? t("Make a Board task") : t("Make {count} Board tasks", { count: cards.length }),
      placeholder: t("Search epics…"),
      items: [{ id: "", label: t("No epic") }, ...epics.map((e) => ({ id: e.id, label: e.title }))],
      hint: t(
        "Each card's first line becomes the task's title and the rest its description; the card then follows the task.",
      ),
      onPick: (item) => void create(item.id || null),
    });
  };
  /** Picks a Board task and adds it as a live card in the middle of the view. */
  const addTaskCard = async () => {
    const current = vaultOperation();
    let tasks: PlannerTask[];
    let epics: Map<string, PlannerEpic>;
    try {
      const [t, e] = await Promise.all([api.plannerTasks(false, false), api.plannerEpics(false, false)]);
      tasks = t;
      epics = new Map(e.map((x) => [x.id, x]));
    } catch (e) {
      if (current())
        useUi
          .getState()
          .showMessage({ text: t("Couldn't read the Board: {error}", { error: errorMessage(e) }), tone: "error" });
      return;
    }
    if (!current() || !s.open.current) return;
    if (!tasks.length) {
      useUi.getState().showMessage({ text: t("There are no tasks on the Board yet."), tone: "info" });
      return;
    }
    const status = (t: PlannerTask) => statusTitle(t.status);
    const byId = new Map(tasks.map((t) => [t.id, t]));
    useUi.getState().openPicker({
      title: t("Add a Board task"),
      placeholder: t("Search tasks…"),
      items: tasks.map((t) => ({
        id: t.id,
        // A sub-task says whose it is.
        label: t.parent_id && byId.has(t.parent_id) ? `${byId.get(t.parent_id)!.title} › ${t.title}` : t.title,
        detail: [t.epic_id ? epics.get(t.epic_id)?.title : null, status(t), t.due_date ? `due ${t.due_date}` : null]
          .filter(Boolean)
          .join(" · "),
      })),
      hint: t("The card follows the task: its title, status and due date update when the Board changes."),
      onPick: (item) => {
        if (!current() || !s.open.current) return;
        addNode({ type: "text", text: byId.get(item.id)?.title ?? item.label, task: item.id, width: 260, height: 110 });
      },
    });
  };
  /**
   * Moves the tasks of the notice to the Board's trash (archiving them first, as the Board does),
   * where they can be restored. Redo would bring back cards of tasks in the trash: it is forgotten,
   * as after any other change.
   */
  const trashStrayTasks = async () => {
    // Not a task a card shows again (the file changed on disk meanwhile, say).
    const shown = new Set(s.docRef.current.nodes.map((n) => n.task));
    const ids = s.strayTasks.filter((id) => !shown.has(id));
    const current = vaultOperation();
    const moved: string[] = [];
    let failure: unknown = null;
    s.setTrashingStray(true);
    try {
      const tasks = new Map((await api.plannerTasks(true, true)).map((t) => [t.id, t]));
      for (const id of ids) {
        let task = tasks.get(id);
        if (task && !task.trashed_at) {
          if (!task.archived_at) task = await api.archivePlannerTask(task.id, task.revision);
          await api.trashPlannerTask(task.id, task.revision);
        }
        moved.push(id);
      }
    } catch (e) {
      failure = e;
    } finally {
      if (s.open.current) s.setTrashingStray(false);
    }
    if (!current()) return;
    const root = useVault.getState().vault?.root;
    if (root) void loadBoardTasks(root);
    for (const id of moved) s.madeTasks.current.delete(id);
    if (moved.length) s.history.dropFuture();
    if (s.open.current) s.setStrayTasks((stray) => stray.filter((id) => !moved.includes(id) && !shown.has(id)));
    const tasks = tn(moved.length, "1 task", "{count} tasks");
    useUi.getState().showMessage(
      failure
        ? {
            text: t("Couldn't move the tasks to the Board's trash: {error}", { error: errorMessage(failure) }),
            tone: "error",
          }
        : {
            text: t("Moved {tasks} to the Board's trash: restore them from Deleted on the Board", { tasks }),
            tone: "info",
          },
    );
  };
  /** A Board task's title as the cards show it (the live title, else the one the card stored). */
  const taskTitle = (task: string, card: CanvasNode | undefined) =>
    useBoardTasks.getState().tasks.get(task)?.title ?? (card?.text?.trim() || t("Board task"));
  /**
   * Makes the task `pair.to` wait on `pair.from` on the Board (`wait` false: stops it waiting), and
   * says so. Only these menu items change the Board: deleting the arrow, undo and redo never do.
   */
  const changeDependency = async (pair: TaskPair, wait: boolean) => {
    const current = vaultOperation();
    const waiter = taskTitle(pair.to, pair.toCard);
    const blocker = taskTitle(pair.from, pair.fromCard);
    try {
      if (wait) await api.plannerAddTaskDependency(pair.to, pair.from);
      else await api.plannerRemoveTaskDependency(pair.to, pair.from);
    } catch (e) {
      if (current())
        useUi.getState().showMessage({
          text: wait
            ? t("Couldn't make “{waiter}” wait on “{blocker}”: {error}", { waiter, blocker, error: errorMessage(e) })
            : t("Couldn't stop “{waiter}” waiting on “{blocker}”: {error}", {
                waiter,
                blocker,
                error: errorMessage(e),
              }),
          tone: "error",
        });
      return;
    }
    if (!current()) return;
    const root = useVault.getState().vault?.root;
    if (root) void loadBoardTasks(root);
    useUi.getState().showMessage({
      text: wait
        ? t("“{waiter}” now waits on “{blocker}”", { waiter, blocker })
        : t("“{waiter}” no longer waits on “{blocker}”", { waiter, blocker }),
      tone: "info",
    });
  };
  /** Whether the Board says `pair.to` waits on `pair.from`. */
  const waitsOn = (pair: TaskPair) =>
    useBoardTasks.getState().tasks.get(pair.to)?.blocked_by?.includes(pair.from) ?? false;
  /** The menu item that adds or removes the dependency an arrow between two task cards stands for. */
  const dependencyItem = (pair: TaskPair): MenuItem => {
    const waiter = taskTitle(pair.to, pair.toCard);
    const blocker = taskTitle(pair.from, pair.fromCard);
    return waitsOn(pair)
      ? {
          label: t("Stop “{waiter}” waiting on “{blocker}”", { waiter, blocker }),
          icon: <KanbanSquare size={14} />,
          action: () => void changeDependency(pair, false),
        }
      : {
          label: t("Make “{waiter}” wait on “{blocker}”", { waiter, blocker }),
          icon: <KanbanSquare size={14} />,
          action: () => void changeDependency(pair, true),
        };
  };
  /** Right after an arrow joins two task cards: make it a dependency on the Board, or just an arrow. */
  const offerDependency = (pair: TaskPair, at?: { x: number; y: number }) => {
    if (!s.open.current || waitsOn(pair)) return;
    const { x, y } = at ?? s.lastPointer.current ?? viewCentre();
    useUi.getState().showMenu(x, y, [dependencyItem(pair), { label: t("Just an arrow"), action: () => {} }]);
  };
  const offerDependencyRef = useRef(offerDependency);
  offerDependencyRef.current = offerDependency;

  const onConnect = useCallback(
    (c: Connection) => {
      if (!c.source || !c.target || c.source === c.target) return;
      const src = parseHandle(c.sourceHandle);
      const tgt = parseHandle(c.targetHandle);
      const edge: CanvasEdge = {
        id: newId(),
        fromNode: c.source,
        toNode: c.target,
        fromSide: src?.side,
        toSide: tgt?.side,
      };
      if (src && src.offset !== 0.5) edge.fromOffset = src.offset;
      if (tgt && tgt.offset !== 0.5) edge.toOffset = tgt.offset;
      const byId = new Map(s.nodesRef.current.map((n) => [n.id, n.data.node]));
      s.setEdges((es) => [...es, toFlowEdge(edge, byId)]);
      queueMicrotask(() => s.commitRef.current());
      // Between two Board task cards: offer to make the target's task wait on the source's (where
      // the drag ended, see onConnectEnd). The arrow stays either way.
      const tasks = taskPair(byId.get(c.source), byId.get(c.target));
      connectedTasks.current = tasks;
      if (tasks)
        window.setTimeout(() => {
          // onConnectEnd didn't come (a click-to-connect): ask where the pointer last was.
          if (connectedTasks.current !== tasks) return;
          connectedTasks.current = null;
          offerDependencyRef.current(tasks);
        }, 0);
    },
    [s.nodesRef, s.setEdges, s.commitRef],
  );
  /** The two task cards just connected, until the menu that offers the dependency opens. */
  const connectedTasks = useRef<TaskPair | null>(null);
  const onConnectEnd = useCallback((e: MouseEvent | TouchEvent) => {
    const tasks = connectedTasks.current;
    if (!tasks) return;
    connectedTasks.current = null;
    const point = "changedTouches" in e ? e.changedTouches[0] : e;
    offerDependencyRef.current(tasks, point && { x: point.clientX, y: point.clientY });
  }, []);
  return { makeBoardTasks, addTaskCard, trashStrayTasks, dependencyItem, onConnect, onConnectEnd };
}
