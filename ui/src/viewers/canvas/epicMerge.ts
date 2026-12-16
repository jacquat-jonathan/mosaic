// "Open as canvas" on an epic: what to add to the epic's canvas so it shows every task of the epic as a
// live task card, with an arrow for each dependency between them. Only what is missing is added: cards
// and arrows already there (and where the person moved them) are left alone.

import type { PlannerTask } from "../../ipc/types";
import { newId, type CanvasDoc, type CanvasEdge, type CanvasNode } from "./jsonCanvas";
import { autoLayout } from "./layout";

/** A task card's size, as "Add Board task" makes it. */
export const TASK_CARD = { width: 260, height: 110 };
/** Room between what is on the canvas and the cards added below it. */
const GAP = 120;

/** The file name for an epic's canvas: its title without the characters a file name can't hold. */
export function epicCanvasName(title: string): string {
  const name = [...title]
    .map((c) => (c.charCodeAt(0) < 32 || '\\/:*?"<>|'.includes(c) ? "-" : c))
    .join("")
    .replace(/^[.\s]+|[.\s]+$/g, "")
    .slice(0, 120)
    .trim();
  return name || "Epic";
}

export interface EpicMerge {
  doc: CanvasDoc;
  /** Ids of the cards and arrows added. */
  cards: string[];
  arrows: string[];
}

/**
 * Adds to `doc` a task card for each of `tasks` without one, and an arrow from a blocker's card to the
 * card of the task that waits on it for each dependency between `tasks` that has no arrow yet. The new
 * cards are laid out along their arrows (the canvas's Layout, left to right) below the cards already
 * there, which don't move.
 */
export function mergeEpic(doc: CanvasDoc, tasks: PlannerTask[], makeId: () => string = newId): EpicMerge {
  const ids = new Set(tasks.map((task) => task.id));
  const cardsOf = new Map<string, string[]>();
  for (const node of doc.nodes) {
    if (typeof node.task !== "string" || !ids.has(node.task)) continue;
    cardsOf.set(node.task, [...(cardsOf.get(node.task) ?? []), node.id]);
  }
  const added: CanvasNode[] = [];
  for (const task of tasks) {
    if (cardsOf.has(task.id)) continue;
    const node: CanvasNode = {
      id: makeId(),
      type: "text",
      text: task.title,
      task: task.id,
      x: 0,
      y: 0,
      ...TASK_CARD,
    };
    added.push(node);
    cardsOf.set(task.id, [node.id]);
  }
  const arrows: CanvasEdge[] = [];
  const linked = (from: string[], to: string[]) =>
    [...doc.edges, ...arrows].some((edge) => from.includes(edge.fromNode) && to.includes(edge.toNode));
  for (const task of tasks) {
    for (const blocker of task.blocked_by ?? []) {
      if (!ids.has(blocker)) continue;
      const from = cardsOf.get(blocker)!,
        to = cardsOf.get(task.id)!;
      if (!linked(from, to)) arrows.push({ id: makeId(), fromNode: from[0], toNode: to[0] });
    }
  }
  if (added.length) {
    const placed = autoLayout(
      added.map((node) => ({ id: node.id, x: 0, y: 0, width: node.width, height: node.height })),
      arrows.map((edge) => ({ from: edge.fromNode, to: edge.toNode })),
      "LR",
    );
    const below = doc.nodes.length
      ? {
          x: Math.min(...doc.nodes.map((node) => node.x)),
          y: Math.max(...doc.nodes.map((node) => node.y + node.height)) + GAP,
        }
      : { x: 0, y: 0 };
    for (const node of added) {
      const at = placed.get(node.id)!;
      node.x = at.x + below.x;
      node.y = at.y + below.y;
    }
  }
  return {
    doc:
      added.length || arrows.length
        ? { ...doc, nodes: [...doc.nodes, ...added], edges: [...doc.edges, ...arrows] }
        : doc,
    cards: added.map((node) => node.id),
    arrows: arrows.map((edge) => edge.id),
  };
}
