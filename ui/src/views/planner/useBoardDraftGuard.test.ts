// @vitest-environment jsdom
import { cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { hasDraft, leaveDraft } from "../../state/drafts";
import { viewPath } from "../specialTabs";
import type { TaskDraft } from "./TaskEditor";
import { useBoardDraftGuard } from "./useBoardDraftGuard";

const BOARD = viewPath("board");

afterEach(cleanup);

const unloadPrevented = () => {
  const event = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
};

test("guards the Board only while the editor has a draft, asking the draft when leaving", async () => {
  const leave = vi.fn(async () => false);
  const draft = { current: { leave, dirty: () => true } as unknown as TaskDraft | null };
  const { rerender, unmount } = renderHook(({ drafting }) => useBoardDraftGuard(drafting, draft), {
    initialProps: { drafting: false },
  });
  expect(hasDraft(BOARD)).toBe(false);
  expect(unloadPrevented()).toBe(false);

  rerender({ drafting: true });
  expect(hasDraft(BOARD)).toBe(true);
  expect(unloadPrevented()).toBe(true);
  expect(await leaveDraft(BOARD)).toBe(false);
  expect(leave).toHaveBeenCalledTimes(1);
  // The guard reads the draft when asked, not when it was registered.
  draft.current = null;
  expect(await leaveDraft(BOARD)).toBe(true);
  expect(hasDraft(BOARD)).toBe(false);

  rerender({ drafting: false });
  rerender({ drafting: true });
  expect(hasDraft(BOARD)).toBe(true);
  unmount();
  expect(hasDraft(BOARD)).toBe(false);
  expect(unloadPrevented()).toBe(false);
});
