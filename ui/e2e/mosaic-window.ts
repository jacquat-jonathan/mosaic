// The dev-only `window.__mosaic` handle that ui/src/main.tsx installs for browser tests, typed from
// the real modules so specs drive the mock vault without casting `window`. Types only: nothing from
// src is loaded into the Node test runner.
import type { finishMockRun, refusedRequests } from "../src/ipc/mock";
import type { useVault } from "../src/state/vault";
import type { useWorkspace } from "../src/state/workspace";

export type MosaicHandle = {
  /** The mock backend's command router (ipc/mock.ts `mockInvoke`). Its reply is `unknown` there;
   * a spec names the shape it reads, e.g. `mockInvoke<{ content: string }>("read_file", { path })`. */
  mockInvoke<T = unknown>(command: string, args: object): Promise<T>;
  /** A file's text in the mock vault now, read without waiting (null when there is none). */
  mockFileText(path: string): string | null;
  /** The requests this page's window was refused, as `{ command, arguments }`, oldest first. */
  refusedRequests: typeof refusedRequests;
  /** The commands this page's window has asked the mock for, sorted; `forgetRequests` starts over. */
  requestedCommands(): string[];
  forgetRequests(): void;
  finishMockRun: typeof finishMockRun;
  useWorkspace: typeof useWorkspace;
  useVault: typeof useVault;
  agentBookmarks(paths: string[]): Promise<void>;
  external(paths: string[]): void;
};

declare global {
  interface Window {
    /** Present only in the dev server outside Tauri (see ui/src/main.tsx). */
    __mosaic: MosaicHandle;
  }
}
