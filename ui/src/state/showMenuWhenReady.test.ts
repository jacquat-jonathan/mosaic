// @vitest-environment jsdom
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { type MenuItem, showMenuWhenReady, useUi } from "./ui";
import { useVault } from "./vault";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}
const items = (label: string): MenuItem[] => [{ label }];
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const shown = () => {
  const menu = useUi.getState().menu;
  return menu && { x: menu.x, y: menu.y, labels: menu.items.map((item) => item.label) };
};

beforeEach(() => {
  useVault.setState({ vault: { root: "/a", name: "a" } });
  useUi.setState({ menu: null, picker: null, message: null });
});
afterEach(() => vi.restoreAllMocks());

test.each(["in order", "in reverse order"])(
  "the latest of two overlapping requests wins, resolved %s",
  async (order) => {
    const first = deferred<MenuItem[]>();
    const second = deferred<MenuItem[]>();
    void showMenuWhenReady(1, 2, () => first.promise);
    void showMenuWhenReady(3, 4, () => second.promise);
    if (order === "in order") {
      first.resolve(items("one"));
      second.resolve(items("two"));
    } else {
      second.resolve(items("two"));
      first.resolve(items("one"));
    }
    await settle();
    expect(shown()).toEqual({ x: 3, y: 4, labels: ["two"] });
  },
);

test("Escape while the menu loads cancels it, and the listeners go away", async () => {
  const build = deferred<MenuItem[]>();
  const remove = vi.spyOn(document, "removeEventListener");
  void showMenuWhenReady(1, 2, () => build.promise);
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
  build.resolve(items("late"));
  await settle();
  expect(useUi.getState().menu).toBeNull();
  expect(remove.mock.calls.map(([type]) => type)).toEqual(expect.arrayContaining(["keydown", "pointerdown"]));
});

test("a pointer press elsewhere while the menu loads cancels it; other keys don't", async () => {
  const build = deferred<MenuItem[]>();
  void showMenuWhenReady(1, 2, () => build.promise);
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "a" }));
  build.resolve(items("kept"));
  await settle();
  expect(shown()).toEqual({ x: 1, y: 2, labels: ["kept"] });

  useUi.setState({ menu: null });
  const slow = deferred<MenuItem[]>();
  void showMenuWhenReady(1, 2, () => slow.promise);
  document.body.dispatchEvent(new Event("pointerdown", { bubbles: true }));
  slow.resolve(items("late"));
  await settle();
  expect(useUi.getState().menu).toBeNull();
});

test("a menu already open is closed when the request starts, and the new one still opens", async () => {
  useUi.getState().showMenu(9, 9, items("old"));
  const build = deferred<MenuItem[]>();
  void showMenuWhenReady(5, 6, () => build.promise);
  expect(useUi.getState().menu).toBeNull();
  build.resolve(items("new"));
  await settle();
  expect(shown()).toEqual({ x: 5, y: 6, labels: ["new"] });
});

test("a menu or picker opening while it loads, or a vault change, drops the request", async () => {
  const a = deferred<MenuItem[]>();
  void showMenuWhenReady(1, 2, () => a.promise);
  useUi.getState().showMenu(7, 7, items("other"));
  a.resolve(items("late"));
  await settle();
  expect(shown()?.labels).toEqual(["other"]);

  useUi.setState({ menu: null });
  const b = deferred<MenuItem[]>();
  void showMenuWhenReady(1, 2, () => b.promise);
  useUi.getState().openPicker({ placeholder: "p", items: [], onPick: () => {} });
  b.resolve(items("late"));
  await settle();
  expect(useUi.getState().menu).toBeNull();

  const c = deferred<MenuItem[]>();
  void showMenuWhenReady(1, 2, () => c.promise);
  useVault.setState({ vault: { root: "/a", name: "a" } });
  c.resolve(items("late"));
  await settle();
  expect(useUi.getState().menu).toBeNull();
});

test("a failed build shows the error, unless a newer request made it stale", async () => {
  const bad = deferred<MenuItem[]>();
  void showMenuWhenReady(1, 2, () => bad.promise);
  bad.reject(new Error("no luck"));
  await settle();
  expect(useUi.getState().message).toMatchObject({ text: "no luck", tone: "error" });
  expect(useUi.getState().menu).toBeNull();

  useUi.setState({ message: null });
  const stale = deferred<MenuItem[]>();
  const good = deferred<MenuItem[]>();
  void showMenuWhenReady(1, 2, () => stale.promise);
  void showMenuWhenReady(3, 4, () => good.promise);
  stale.reject(new Error("old failure"));
  good.resolve(items("fine"));
  await settle();
  expect(useUi.getState().message).toBeNull();
  expect(shown()).toEqual({ x: 3, y: 4, labels: ["fine"] });
});

test("the button that opened the menu closes it without building; another button opens its own", async () => {
  const [first, second] = [document.createElement("button"), document.createElement("button")];
  document.body.append(first, second);
  await showMenuWhenReady(1, 2, async () => items("first"), first);
  expect(useUi.getState().menu?.trigger).toBe(first);

  const build = vi.fn(async () => items("again"));
  await showMenuWhenReady(1, 2, build, first);
  expect(useUi.getState().menu).toBeNull();
  expect(build).not.toHaveBeenCalled();
  await showMenuWhenReady(1, 2, build, first);
  expect(shown()?.labels).toEqual(["again"]);

  await showMenuWhenReady(3, 4, async () => items("second"), second);
  expect(shown()).toEqual({ x: 3, y: 4, labels: ["second"] });
  expect(useUi.getState().menu?.trigger).toBe(second);
  document.body.replaceChildren();
});
