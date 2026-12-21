// In-memory stand-in for mosaic-core, used when the UI runs outside Tauri (browser dev, Vitest).
// It mirrors the core's semantics closely enough for UI work; it is not a second implementation to keep in sync
// feature-for-feature. The code is in ./mock/, by area; this entry builds the command table from it.

import type { commands } from "./bindings";
import { M } from "./mock/state";
import { setCommands } from "./mock/registry";
import { guarded } from "./mock/surface";
import { seed } from "./mock/seed";
import {
  indexCommands,
  plannerCommands,
  todosCommands,
  eventsCommands,
  agentsCommands,
  filesCommands,
  appCommands,
  calendarSyncCommands,
  tagsCommands,
  replaceCommands,
} from "./mock/commands/all";
export { bindingCall, mockCommandTable } from "./mock/registry";
export { mockExternalDelete, mockExternalDirectory, mockFileText, mockHiddenFile } from "./mock/files";
export { mockInvoke } from "./mock/invoke";
export { mockPropose, finishMockRun, mockAgentInvoke } from "./mock/workflows";
export { resetMock } from "./mock/vault";
export { forgetRequests, refusedRequests, requestedCommands } from "./mock/surface";

M.echoing = false;
seed();
M.echoing = true;

/** The mock backend: one function per command in ./bindings.ts, so the compiler checks every
 * result against the Rust types and fails when a command is added, renamed or removed. */
const all: typeof commands = {
  ...indexCommands,
  ...plannerCommands,
  ...todosCommands,
  ...eventsCommands,
  ...agentsCommands,
  ...filesCommands,
  ...appCommands,
  ...calendarSyncCommands,
  ...tagsCommands,
  ...replaceCommands,
};
setCommands(all);
/** The commands as a page calls them: each checked against the window the page is (./mock/surface.ts). */
export const mockCommands: typeof commands = guarded(all);
