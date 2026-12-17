import { useEffect, type RefObject } from "react";
import { registerDraft } from "../../state/drafts";
import { viewPath } from "../specialTabs";
import type { TaskDraft } from "./TaskEditor";

const BOARD = viewPath("board");

/**
 * While the Board's task editor has a draft, leaving the Board asks about its unsaved edits first, and
 * closing the window asks the browser to confirm.
 */
export function useBoardDraftGuard(drafting: boolean, draft: RefObject<TaskDraft | null>) {
  // `draft` is the Board's ref, the same object on every render, so only `drafting` reruns this.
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
  }, [drafting, draft]);
}
