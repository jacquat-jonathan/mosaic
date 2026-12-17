// File history, like the core's (crates/mosaic-core/src/history.rs), much simplified.

import type { Version } from "../types";
import { M, type MockVersion } from "./state";
import { files, hash } from "./files";

export function track(
  path: string,
  action: Version["action"],
  content: string | null,
  extra: Partial<MockVersion> = {},
) {
  M.versions.push({
    id: M.nextVersion++,
    path,
    time: Date.now(),
    source: "app",
    actor: null,
    action,
    hash: content === null ? "" : hash(content),
    size: content?.length ?? 0,
    from_path: null,
    content,
    ...extra,
  });
}
/** Like `History::keep_before`: before a file's first tracked change, or a change made outside
 *  history, its current text is kept so the change can be undone. */
export function keepBefore(path: string) {
  const current = files.get(path);
  if (!current) return;
  const last = M.versions.filter((v) => v.path === path).pop();
  if (!last || last.hash !== hash(current.content)) track(path, "before", current.content);
}
