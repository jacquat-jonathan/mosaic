// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useRef, useState } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { useKeptFocus, useSerialQueue } from "./plannerFocus";

afterEach(cleanup);

/** Items drawn as buttons in one of two lists: moving one draws it as a new element, as a column change does. */
function Lists({ controls }: { controls: { current: Controls | null } }) {
  const root = useRef<HTMLDivElement>(null),
    [side, setSide] = useState<Record<string, "left" | "right" | "hidden">>({ a: "left", b: "left" }),
    focus = useKeptFocus(
      root,
      (id) => root.current?.querySelector<HTMLElement>(`[data-id="${id}"]`) ?? null,
      () => root.current?.querySelector<HTMLElement>("[data-stand]") ?? null,
    );
  controls.current = { ...focus, put: (id, where) => setSide((current) => ({ ...current, [id]: where })) };
  const list = (where: "left" | "right") => (
    <ul key={where} aria-label={where}>
      {Object.keys(side)
        .filter((id) => side[id] === where)
        .map((id) => (
          <li key={id}>
            <button type="button" data-id={id}>
              {id}
            </button>
          </li>
        ))}
    </ul>
  );
  return (
    <div ref={root}>
      <button type="button" data-stand>
        cell
      </button>
      {list("left")}
      {list("right")}
      <button type="button">elsewhere</button>
    </div>
  );
}
type Controls = { keep(id: string): void; settle(): void; put(id: string, where: "left" | "right" | "hidden"): void };

const lists = () => {
  const controls: { current: Controls | null } = { current: null };
  render(<Lists controls={controls} />);
  return {
    keep: (id: string) => controls.current!.keep(id),
    settle: () => act(() => controls.current!.settle()),
    put: (id: string, where: "left" | "right" | "hidden") => act(() => controls.current!.put(id, where)),
  };
};
const item = (id: string) => screen.getByRole("button", { name: id });

describe("focus kept on a moved item", () => {
  it("goes back to the item when the move drew it as a new element", () => {
    const view = lists();
    item("a").focus();
    view.keep("a");
    view.put("a", "right");
    expect(document.activeElement).toBe(item("a"));
    view.settle();
    expect(document.activeElement).toBe(item("a"));
  });

  it("stands on the fallback while the item isn't drawn, then returns to it", () => {
    const view = lists();
    item("a").focus();
    view.keep("a");
    view.put("a", "hidden");
    expect(document.activeElement).toBe(item("cell"));
    view.put("a", "right");
    expect(document.activeElement).toBe(item("a"));
    view.settle();
    expect(document.activeElement).toBe(item("a"));
  });

  it("returns to an item that shows up after the move settled, unless a key or a press came first", () => {
    const view = lists();
    item("a").focus();
    view.keep("a");
    view.put("a", "hidden");
    view.settle();
    expect(document.activeElement).toBe(item("cell"));
    view.put("a", "left");
    expect(document.activeElement).toBe(item("a"));

    view.keep("a");
    view.put("a", "hidden");
    view.settle();
    fireEvent.keyDown(item("cell"), { key: "ArrowDown" });
    view.put("a", "left");
    expect(document.activeElement).toBe(item("cell"));

    view.keep("b");
    view.put("b", "hidden");
    view.settle();
    fireEvent.pointerDown(item("cell"));
    view.put("b", "right");
    expect(document.activeElement).toBe(item("cell"));
  });

  it("leaves a focus the person moved elsewhere", () => {
    const view = lists();
    item("a").focus();
    view.keep("a");
    item("elsewhere").focus();
    view.put("a", "right");
    view.settle();
    expect(document.activeElement).toBe(item("elsewhere"));
  });

  it("does nothing when no move is under way", () => {
    const view = lists();
    item("a").focus();
    view.settle();
    view.put("a", "right");
    expect(document.activeElement).toBe(document.body);
  });
});

/** Counts the steps that ran; each step logs the count it found. */
function Counter({ log, enqueueRef }: { log: string[]; enqueueRef: { current: ((label: string) => void) | null } }) {
  const [count, setCount] = useState(0),
    latest = useRef(count),
    enqueue = useSerialQueue();
  latest.current = count;
  enqueueRef.current = (label) =>
    enqueue(async () => {
      // What the step reads is what the step before it left.
      log.push(`${label}:${latest.current}`);
      await Promise.resolve();
      if (label === "fails") throw new Error("write failed");
      setCount((value) => value + 1);
    });
  return <output>{count}</output>;
}

describe("keyboard moves run one after the other", () => {
  const flush = () => act(async () => void (await new Promise((resolve) => setTimeout(resolve, 0))));

  it("starts each step after a render that follows the step before it", async () => {
    const log: string[] = [],
      enqueue: { current: ((label: string) => void) | null } = { current: null };
    render(<Counter log={log} enqueueRef={enqueue} />);
    act(() => {
      enqueue.current!("first");
      enqueue.current!("second");
      enqueue.current!("third");
    });
    for (let turn = 0; turn < 4; turn++) await flush();
    expect(log).toEqual(["first:0", "second:1", "third:2"]);
    expect(screen.getByRole("status").textContent).toBe("3");
  });

  it("goes on after a step that failed, and drops what a held key piles up", async () => {
    const log: string[] = [],
      enqueue: { current: ((label: string) => void) | null } = { current: null };
    render(<Counter log={log} enqueueRef={enqueue} />);
    act(() => {
      enqueue.current!("fails");
      for (let press = 0; press < 20; press++) enqueue.current!(`held${press}`);
    });
    for (let turn = 0; turn < 12; turn++) await flush();
    // The failing step, then the eight that could wait: the rest were dropped.
    expect(log).toHaveLength(8);
    expect(log[0]).toBe("fails:0");
    expect(log.at(-1)).toBe("held6:6");
  });

  it("stops quietly when the view closes with moves waiting", async () => {
    const log: string[] = [],
      enqueue: { current: ((label: string) => void) | null } = { current: null };
    const view = render(<Counter log={log} enqueueRef={enqueue} />);
    act(() => {
      enqueue.current!("first");
      enqueue.current!("second");
    });
    view.unmount();
    await flush();
    expect(log).toEqual(["first:0"]);
  });
});
