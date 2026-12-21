import { afterEach, expect, test, vi } from "vitest";
import { applyLanguageChange, RESTART_NOTICE, type ApplyDeps } from "./apply";
import { install } from "./index";

afterEach(() => {
  install({ language: "en" });
  vi.useRealTimers();
});

const deps = (over: Partial<ApplyDeps> = {}) => ({
  stored: vi.fn(() => "pseudo" as const),
  leave: vi.fn(async () => true),
  discard: vi.fn(async () => false),
  reload: vi.fn(),
  notify: vi.fn(),
  ...over,
});

test("a window saves, then reloads into the new language", async () => {
  const d = deps();
  expect(await applyLanguageChange("pseudo", d)).toBe("reloaded");
  expect(d.leave).toHaveBeenCalledOnce();
  expect(d.reload).toHaveBeenCalledOnce();
});

test("a stale event, or one for the language already shown, changes nothing", async () => {
  const stale = deps({ stored: () => "en" });
  expect(await applyLanguageChange("pseudo", stale)).toBe("stale");
  install({ language: "pseudo" });
  const same = deps();
  expect(await applyLanguageChange("pseudo", same)).toBe("current");
  for (const d of [stale, same]) {
    expect(d.leave).not.toHaveBeenCalled();
    expect(d.reload).not.toHaveBeenCalled();
  }
});

test("a person who keeps unsaved changes stays, and is told how to finish", async () => {
  const d = deps({ leave: async () => false });
  expect(await applyLanguageChange("pseudo", d)).toBe("kept");
  expect(d.reload).not.toHaveBeenCalled();
  expect(d.notify).toHaveBeenCalledWith(RESTART_NOTICE);
});

test("a save that fails asks the discard question, and reloads only on an explicit discard", async () => {
  const kept = deps({ leave: () => Promise.reject(new Error("disk full")) });
  expect(await applyLanguageChange("pseudo", kept)).toBe("kept");
  expect(kept.discard).toHaveBeenCalledOnce();
  expect(kept.reload).not.toHaveBeenCalled();
  expect(kept.notify).toHaveBeenCalledWith(RESTART_NOTICE);
  const dropped = deps({ leave: () => Promise.reject(new Error("disk full")), discard: async () => true });
  expect(await applyLanguageChange("pseudo", dropped)).toBe("reloaded");
  expect(dropped.reload).toHaveBeenCalledOnce();
});

test("a save that never settles gives up after the timeout, without reloading", async () => {
  vi.useFakeTimers();
  const d = deps({ leave: () => new Promise<boolean>(() => {}) });
  const outcome = applyLanguageChange("pseudo", d);
  await vi.advanceTimersByTimeAsync(5000);
  expect(await outcome).toBe("timeout");
  expect(d.reload).not.toHaveBeenCalled();
  expect(d.notify).toHaveBeenCalledWith(RESTART_NOTICE);
});

test("the question about unsaved notes is not timed: an answer after 6 s still changes the language", async () => {
  vi.useFakeTimers();
  const d = deps({
    leave: async (mayAsk) => {
      expect(mayAsk()).toBe(true);
      await new Promise((done) => setTimeout(done, 6000));
      return true;
    },
  });
  const outcome = applyLanguageChange("pseudo", d);
  await vi.advanceTimersByTimeAsync(6000);
  expect(await outcome).toBe("reloaded");
  expect(d.reload).toHaveBeenCalledOnce();
  expect(d.notify).not.toHaveBeenCalled();
});

test("after the timeout, a question that would come late is never asked", async () => {
  vi.useFakeTimers();
  let late: boolean | undefined;
  const d = deps({
    leave: async (mayAsk) => {
      await new Promise((done) => setTimeout(done, 6000));
      late = mayAsk();
      return false;
    },
  });
  const outcome = applyLanguageChange("pseudo", d);
  await vi.advanceTimersByTimeAsync(5000);
  expect(await outcome).toBe("timeout");
  await vi.advanceTimersByTimeAsync(1000);
  expect(late).toBe(false);
  expect(d.reload).not.toHaveBeenCalled();
});
