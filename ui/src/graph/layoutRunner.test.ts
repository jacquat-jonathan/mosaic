import { beforeEach, expect, test } from "vitest";
import type { LinkGraph } from "../ipc/types";
import { layout } from "./graph";
import {
  REMEMBERED_LAYOUTS,
  createLayoutRunner,
  forgetLayoutsForTests,
  graphKey,
  rememberLayout,
  rememberedLayout,
  type LayoutRequest,
  type LayoutWorker,
} from "./layoutRunner";

const note = (id: string) => ({ id, path: id, title: id, missing: false });
const chain = (names: string[]): LinkGraph => ({
  nodes: names.map(note),
  edges: names.slice(1).map((name, i) => ({ source: names[i], target: name })),
});

/** A worker that answers when the test says so, with the positions `layout()` gives. */
class FakeWorker implements LayoutWorker {
  onmessage: LayoutWorker["onmessage"] = null;
  onerror: LayoutWorker["onerror"] = null;
  requests: LayoutRequest[] = [];
  terminated = false;
  postMessage(message: LayoutRequest) {
    this.requests.push(message);
  }
  terminate() {
    this.terminated = true;
  }
  answer(request = this.requests[this.requests.length - 1]) {
    const positions = layout({
      nodes: request.nodes.map((id) => ({ id })),
      edges: request.edges.map(([source, target]) => ({ source, target })),
    } as LinkGraph);
    const xy = new Float64Array(request.nodes.flatMap((id) => [positions.get(id)!.x, positions.get(id)!.y]));
    this.onmessage?.({ data: { id: request.id, xy } });
  }
}

beforeEach(forgetLayoutsForTests);

test("the key changes with the notes, their order and the links, and with nothing else", () => {
  const graph = chain(["A.md", "B.md", "C.md"]);
  const key = graphKey(graph);
  expect(graphKey(chain(["A.md", "B.md", "C.md"]))).toBe(key);
  // Titles and tags don't move a note.
  expect(graphKey({ ...graph, nodes: graph.nodes.map((n) => ({ ...n, title: "Renamed" })) })).toBe(key);
  expect(graphKey(chain(["A.md", "C.md", "B.md"]))).not.toBe(key);
  expect(graphKey({ ...graph, edges: graph.edges.slice(1) })).not.toBe(key);
  expect(
    graphKey({ ...graph, edges: [...graph.edges].reverse().map((e) => ({ source: e.target, target: e.source })) }),
  ).not.toBe(key);
  // Where one name ends and the next begins matters.
  expect(graphKey(chain(["ab", "c"]))).not.toBe(graphKey(chain(["a", "bc"])));
});

test("the last layouts are remembered, the one used longest ago is forgotten first", () => {
  const made = (i: number) => new Map([[`n${i}`, { x: i, y: i }]]);
  for (let i = 0; i < REMEMBERED_LAYOUTS; i++) rememberLayout(`k${i}`, made(i));
  expect(rememberedLayout("k0")?.get("n0")).toEqual({ x: 0, y: 0 });
  // k0 was just used: adding one more forgets k1.
  rememberLayout("new", made(99));
  expect(rememberedLayout("k1")).toBeUndefined();
  expect(rememberedLayout("k0")).toBeDefined();
  expect(rememberedLayout("new")).toBeDefined();
  expect(rememberedLayout(`k${REMEMBERED_LAYOUTS - 1}`)).toBeDefined();
});

test("the worker's answer is the layout the view would have made itself", async () => {
  const worker = new FakeWorker();
  const runner = createLayoutRunner(() => worker);
  expect(runner.available()).toBe(true);
  const graph = chain(["A.md", "B.md", "C.md", "D.md"]);
  const pending = runner.run(graph);
  expect(worker.requests).toHaveLength(1);
  expect(worker.requests[0].nodes).toEqual(["A.md", "B.md", "C.md", "D.md"]);
  expect(worker.requests[0].edges).toEqual([
    ["A.md", "B.md"],
    ["B.md", "C.md"],
    ["C.md", "D.md"],
  ]);
  worker.answer();
  expect(await pending).toEqual(layout(graph));
  // The same worker serves the next graph.
  const next = runner.run(chain(["X.md", "Y.md"]));
  worker.answer();
  expect((await next)?.size).toBe(2);
  expect(worker.terminated).toBe(false);
});

test("a newer graph stops the layout of the one before it", async () => {
  const workers: FakeWorker[] = [];
  const runner = createLayoutRunner(() => {
    workers.push(new FakeWorker());
    return workers[workers.length - 1];
  });
  const first = runner.run(chain(["A.md", "B.md"]));
  const second = runner.run(chain(["C.md", "D.md", "E.md"]));
  // The first is given up, its worker stopped rather than waited for.
  expect(await first).toBeNull();
  expect(workers).toHaveLength(2);
  expect(workers[0].terminated).toBe(true);
  // A late answer from the stopped worker changes nothing.
  workers[0].answer();
  workers[1].answer();
  expect([...(await second)!.keys()]).toEqual(["C.md", "D.md", "E.md"]);
});

test("without a worker, or once it fails, the caller lays out itself", async () => {
  const none = createLayoutRunner(null);
  expect(none.available()).toBe(false);
  expect(await none.run(chain(["A.md"]))).toBeNull();

  const worker = new FakeWorker();
  const failing = createLayoutRunner(() => worker);
  const pending = failing.run(chain(["A.md", "B.md"]));
  worker.onerror?.(new Error("the worker script didn't load"));
  expect(await pending).toBeNull();
  expect(worker.terminated).toBe(true);
  expect(failing.available()).toBe(false);
  expect(await failing.run(chain(["A.md"]))).toBeNull();

  const refused = createLayoutRunner(() => {
    throw new Error("workers are blocked");
  });
  expect(await refused.run(chain(["A.md"]))).toBeNull();
  expect(refused.available()).toBe(false);
});
