// The mock's events, dispatched on `window` as `mock-<name>`, and the watcher's echo of the app's own
// changes.

import { M } from "./state";

/** Like the real watcher, which reports the app's own writes too: about 100 ms after a change to the
 *  vault, one `vault-changed` names every path changed since. A vault switch drops what's pending. */
export function echo(path: string) {
  if (!M.echoing) return;
  M.pendingEcho.add(path);
  if (M.echoTimer) return;
  const root = M.mockRoot;
  M.echoTimer = setTimeout(() => {
    M.echoTimer = null;
    const paths = [...M.pendingEcho];
    M.pendingEcho.clear();
    if (root === M.mockRoot && typeof window !== "undefined") emit("vault-changed", { paths, root_missing: false });
  }, 100);
}
export function cancelEcho() {
  if (M.echoTimer) clearTimeout(M.echoTimer);
  M.echoTimer = null;
  M.pendingEcho.clear();
}
export const mockSession = () => ({ root: M.mockRoot, vault_id: "mock-vault", generation: String(M.mockGeneration) });

export const emit = (name: string, detail: unknown) => {
  if (name === "vault-changed") detail = { hidden_paths: [], ...(detail as object), session: mockSession() };
  else if (name === "open-note") detail = { ...(detail as object), session: mockSession() };
  else if (name === "planner-changed") detail = { ...(detail as object), session: mockSession() };
  else if (name === "calendar-sync-changed") detail = { session: mockSession() };
  window.dispatchEvent(new CustomEvent(`mock-${name}`, { detail }));
};
