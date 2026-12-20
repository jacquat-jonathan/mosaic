// Calls a mock command by its Tauri name: the dev handle, raw-bytes import and agent fixtures.

import { isTextKind, kindOf, mediaType } from "../kinds";
import { cmds, mockCommandTable } from "./registry";
import { refuse } from "./surface";
import { files, err, norm, exists, write, checkGeneration } from "./files";
import { mockCalendarSync } from "./calendarSync";

/** Calls a mock command by its Tauri name with named arguments (dev handle, raw-bytes import). */
export async function mockInvoke(cmd: string, a: Record<string, unknown>): Promise<unknown> {
  // As any request of the page: checked against the window it comes from.
  const refused = refuse(cmd, a);
  if (refused) throw refused;
  const typed = mockCommandTable().get(cmd);
  if (typed) {
    const [name, params] = typed;
    return (cmds()[name] as (...args: unknown[]) => Promise<unknown>)(...params.map((p) => a[p]));
  }
  switch (cmd) {
    case "import_file": {
      checkGeneration(a.generation);
      // Binary files are kept as data: URLs, like the mock's sample images.
      const p = norm(a.path);
      const bytes = new Uint8Array(a.bytes as ArrayLike<number>);
      const kind = kindOf(p);
      const type = kind === "pdf" ? "application/pdf" : (mediaType(p) ?? `image/${p.split(".").pop()}`);
      const content = !isTextKind(kind)
        ? `data:${type};base64,${btoa(Array.from(bytes, (b) => String.fromCharCode(b)).join(""))}`
        : new TextDecoder().decode(bytes);
      const dot = p.lastIndexOf(".") > p.lastIndexOf("/") + 1 ? p.lastIndexOf(".") : p.length;
      let target = p;
      for (let n = 1; exists(target); n++) target = `${p.slice(0, dot)} ${n}${p.slice(dot)}`;
      return write(target, content);
    }
    case "read_raw": {
      const f = files.get(norm(a.path));
      if (!f) throw err("not_found", `not found: ${a.path}`);
      return f.content;
    }
    case "mock_calendar_sync":
      return mockCalendarSync(a);
    default:
      throw err("invalid", `mock: unknown command ${cmd}`);
  }
}
