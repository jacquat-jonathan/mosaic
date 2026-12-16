import { describe, expect, it } from "vitest";
import type { PlannerTask } from "../../ipc/types";
import type { CanvasDoc } from "./jsonCanvas";
import { epicCanvasName, mergeEpic, TASK_CARD } from "./epicMerge";

const task = (id: string, blocked_by: string[] = []) => ({ id, title: `Task ${id}`, blocked_by }) as PlannerTask;
const ids = () => {
  let n = 0;
  return () => `n${++n}`;
};

describe("epicCanvasName", () => {
  it("keeps the title, without what a file name can't hold", () => {
    expect(epicCanvasName("Billing: Q1/Q2")).toBe("Billing- Q1-Q2");
    expect(epicCanvasName("  .hidden. ")).toBe("hidden");
    expect(epicCanvasName("///")).toBe("---");
    expect(epicCanvasName("  ")).toBe("Epic");
  });
});

describe("mergeEpic", () => {
  const tasks = [task("a"), task("b", ["a"]), task("c", ["b", "elsewhere"])];

  it("makes a live card per task and an arrow per dependency, laid out left to right", () => {
    const { doc, cards, arrows } = mergeEpic({ nodes: [], edges: [] }, tasks, ids());
    expect(cards).toHaveLength(3);
    expect(arrows).toHaveLength(2);
    expect(doc.nodes.map((n) => [n.task, n.text, n.type, n.width, n.height])).toEqual([
      ["a", "Task a", "text", TASK_CARD.width, TASK_CARD.height],
      ["b", "Task b", "text", TASK_CARD.width, TASK_CARD.height],
      ["c", "Task c", "text", TASK_CARD.width, TASK_CARD.height],
    ]);
    const card = (taskId: string) => doc.nodes.find((n) => n.task === taskId)!;
    // The blocker's card points at the card of the task that waits on it.
    expect(doc.edges.map((e) => [e.fromNode, e.toNode])).toEqual([
      [card("a").id, card("b").id],
      [card("b").id, card("c").id],
    ]);
    expect(card("a").x).toBe(0);
    expect(card("a").x).toBeLessThan(card("b").x);
    expect(card("b").x).toBeLessThan(card("c").x);
  });

  it("adds only what is missing, below the cards already there, which don't move", () => {
    const first = mergeEpic({ nodes: [], edges: [] }, tasks.slice(0, 2), ids()).doc;
    const moved: CanvasDoc = {
      ...first,
      nodes: first.nodes.map((n, i) => ({ ...n, x: 500 + i * 400, y: -40 })),
      edges: [],
    };
    const again = mergeEpic(moved, tasks, () => `new${Math.random()}`);
    expect(again.doc.nodes.slice(0, 2)).toEqual(moved.nodes);
    expect(again.cards).toHaveLength(1);
    // The a → b arrow the person deleted comes back, with the new b → c one.
    expect(again.arrows).toHaveLength(2);
    const added = again.doc.nodes[2];
    expect(added.task).toBe("c");
    expect(added.x).toBe(500);
    expect(added.y).toBe(-40 + TASK_CARD.height + 120);
  });

  it("changes nothing when every card and arrow is there, also with a card's arrow drawn to a copy", () => {
    const { doc } = mergeEpic({ nodes: [], edges: [] }, tasks, ids());
    const copy = { ...doc.nodes[1], id: "copy" };
    const withCopy: CanvasDoc = {
      nodes: [...doc.nodes, copy],
      edges: doc.edges.map((e) => (e.toNode === doc.nodes[1].id ? { ...e, toNode: "copy" } : e)),
    };
    const again = mergeEpic(withCopy, tasks, ids());
    expect(again.doc).toBe(withCopy);
    expect(again.cards).toEqual([]);
    expect(again.arrows).toEqual([]);
  });
});
