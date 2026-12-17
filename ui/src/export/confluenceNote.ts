// The quick actions behind "Copy for Confluence" and "Export for Confluence…" (see confluence.ts for
// the conversion itself).

import { api } from "../ipc/api";
import { errorMessage } from "../ipc/types";
import { resolveLink } from "../links";
import { useUi } from "../state/ui";
import { useVault } from "../state/vault";
import { parentOf } from "../paths";
import { useWorkspace } from "../state/workspace";
import { type ConfluenceFlavor, type ConfluenceResult, splitFrontmatter, toConfluence } from "./confluence";

const titleOf = (path: string) =>
  path
    .split("/")
    .pop()!
    .replace(/\.(md|markdown)$/i, "");

/** The note as open (unsaved edits included), or as saved. */
async function noteText(path: string): Promise<string> {
  const buf = useWorkspace.getState().buffers[path];
  return buf?.content != null ? buf.content : ((await api.read(path)).content ?? "");
}

/** The note converted, with its links resolved in the vault. Also returns the note's Markdown. */
export async function noteForConfluence(
  path: string,
  flavor: ConfluenceFlavor,
): Promise<ConfluenceResult & { markdown: string }> {
  const markdown = await noteText(path);
  const { entries, aliases } = useVault.getState();
  const result = toConfluence(markdown, flavor, {
    resolve: (target, markdownLink) => resolveLink(target, entries, path, aliases, markdownLink),
  });
  return { ...result, markdown };
}

/** "pic.png", "pic.png and spec.pdf", "its 4 files (a.png, b.png, c.png…)". */
function attachmentList(names: string[]): string {
  if (names.length === 1) return names[0];
  if (names.length === 2) return `${names[0]} and ${names[1]}`;
  const shown = names.slice(0, 3).join(", ");
  return `its ${names.length} files (${shown}${names.length > 3 ? "…" : ""})`;
}

const say = (text: string, tone: "info" | "error" = "info") => useUi.getState().showMessage({ text, tone });

/** Copies through a `copy` event, which can set HTML where the async clipboard API is missing. */
function copyWithEvent(html: string, text: string): boolean {
  let set = false;
  const onCopy = (event: ClipboardEvent) => {
    if (!event.clipboardData) return;
    event.clipboardData.setData("text/html", html);
    event.clipboardData.setData("text/plain", text);
    event.preventDefault();
    set = true;
  };
  document.addEventListener("copy", onCopy);
  try {
    return document.execCommand("copy") && set;
  } catch {
    return false;
  } finally {
    document.removeEventListener("copy", onCopy);
  }
}

/**
 * Puts `content` on the clipboard as HTML with a plain-text fallback. Call it straight from the click
 * or key press: WebKit only lets a page write the clipboard during one, so the write starts now and
 * the clipboard item waits for the content. Returns "plain" when only text could be copied.
 */
export async function writeRichClipboard(content: Promise<{ html: string; text: string }>): Promise<"rich" | "plain"> {
  const clipboard = typeof navigator === "undefined" ? undefined : navigator.clipboard;
  if (typeof ClipboardItem !== "undefined" && clipboard?.write) {
    const blob = (type: string, pick: (c: { html: string; text: string }) => string) => {
      const made = content.then((c) => new Blob([pick(c)], { type }));
      // A failed conversion is reported below, once, whichever of these the browser waits on.
      made.catch(() => {});
      return made;
    };
    try {
      await clipboard.write([
        new ClipboardItem({
          "text/html": blob("text/html", (c) => c.html),
          "text/plain": blob("text/plain", (c) => c.text),
        }),
      ]);
      return "rich";
    } catch {
      // A failed conversion is the error to report, not the clipboard's; otherwise try another way.
      await content;
    }
  }
  const { html, text } = await content;
  if (copyWithEvent(html, text)) return "rich";
  if (!clipboard?.writeText) throw new Error("The clipboard isn't available here.");
  await clipboard.writeText(text);
  return "plain";
}

/**
 * "Copy for Confluence": the note as HTML for Confluence's editor (Markdown as the plain-text
 * fallback, which Confluence also converts when pasted). Run it from a click or key press.
 */
export function copyNoteForConfluence(path: string): Promise<void> {
  const note = noteForConfluence(path, "paste");
  const content = note.then((n) => ({ html: n.html, text: splitFrontmatter(n.markdown).body }));
  return writeRichClipboard(content).then(
    async (how) => {
      const { attachments } = await note;
      const upload = attachments.length ? `, then upload ${attachmentList(attachments)} to it` : "";
      say(
        how === "rich"
          ? `Copied for Confluence — paste into a Confluence page${upload}.`
          : `Copied as Markdown — paste into a Confluence page${upload}.`,
      );
    },
    (cause) => say(`Couldn't copy for Confluence: ${errorMessage(cause)}`, "error"),
  );
}

/**
 * "Export for Confluence…": writes the note in Confluence storage format as `<note>.confluence.xml`
 * next to it (never overwriting) and opens it. Returns the file's path, or null when it failed.
 */
export async function exportNoteForConfluence(path: string): Promise<string | null> {
  try {
    const { html, attachments } = await noteForConfluence(path, "storage");
    const dir = parentOf(path);
    const name = `${titleOf(path)}.confluence.xml`;
    const written = await api.importFile(dir ? `${dir}/${name}` : name, new TextEncoder().encode(`${html}\n`));
    await useWorkspace.getState().open(written.path, { newTab: true });
    const upload = attachments.length
      ? ` Upload ${attachmentList(attachments)} to the page as ${attachments.length === 1 ? "an attachment" : "attachments"}.`
      : "";
    say(`Exported ${written.path.split("/").pop()} in Confluence storage format.${upload}`);
    return written.path;
  } catch (cause) {
    say(`Couldn't export for Confluence: ${errorMessage(cause)}`, "error");
    return null;
  }
}
