// @vitest-environment jsdom
import { expect, test, vi } from "vitest";
import events from "../../../fixtures/events.json";
import { mockInvoke, mockPropose, resetMock } from "./mock";
import type { IndexProgress } from "./types";

test("mock emits the same vault, history and planner envelopes as Tauri", async () => {
  resetMock();
  // The mock echoes its own writes the way the watcher does, a moment later.
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const received: Record<string, unknown> = {};
  const names = ["vault-changed", "history-changed", "planner-changed"] as const;
  const listeners = names.map((name) => {
    const listener = (event: Event) => {
      received[name] = (event as CustomEvent).detail;
    };
    window.addEventListener(`mock-${name}`, listener);
    return () => window.removeEventListener(`mock-${name}`, listener);
  });
  try {
    await mockInvoke("create_file", { path: "Note.md", content: "old", root: null });
    const id = mockPropose("Note.md", "new");
    await mockInvoke("accept_proposal", { id, force: false, content: null });
    await mockInvoke("planner_create_task", {
      input: {
        title: "Task",
        description: "",
        status: "new",
        epic_id: null,
        parent_id: null,
        due_date: null,
        estimate_minutes: null,
      },
    });
    expect(received["vault-changed"]).toBeUndefined();
    vi.advanceTimersByTime(100);
    for (const name of names) expect(received[name]).toEqual(events[name]);
    // Index progress is produced by the host, not simulated by the in-memory backend.
    const progress: IndexProgress = events["index-progress"];
    expect(progress.finished).toBe(false);
  } finally {
    vi.useRealTimers();
    for (const remove of listeners) remove();
  }
});

test("the mock announces calendar sync with the same envelope as Tauri", async () => {
  resetMock();
  let received: unknown;
  const listener = (event: Event) => {
    received = (event as CustomEvent).detail;
  };
  window.addEventListener("mock-calendar-sync-changed", listener);
  try {
    // It names no account and carries no detail: the views ask for the overview again.
    await mockInvoke("mock_calendar_sync", { op: "vault_copy", value: false });
    expect(received).toEqual(events["calendar-sync-changed"]);
  } finally {
    window.removeEventListener("mock-calendar-sync-changed", listener);
  }
});
