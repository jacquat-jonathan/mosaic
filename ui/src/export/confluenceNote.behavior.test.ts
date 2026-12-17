// @vitest-environment jsdom
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { api } from "../ipc/api";
import { useUi } from "../state/ui";
import { useVault } from "../state/vault";
import { useWorkspace } from "../state/workspace";
import type { Buffer } from "../state/buffers";
import {
  copyNoteForConfluence,
  exportNoteForConfluence,
  noteForConfluence,
  writeRichClipboard,
} from "./confluenceNote";

const NOTE = `---
status: draft
---
# Plan
> [!warning] Careful
> See [[Target]] and ![[Images/pic.png]].
`;

const buffer = (path: string, content: string): Buffer => ({
  path,
  kind: "markdown",
  content,
  baseHash: "hash",
  dirty: true,
  conflict: null,
  deleted: false,
  error: null,
  version: 1,
});

/** Records what a test put on the clipboard. */
class FakeClipboardItem {
  constructor(readonly items: Record<string, Promise<Blob>>) {}
}

const written: Record<string, string>[] = [];

function stubClipboard(write?: (items: FakeClipboardItem[]) => Promise<void>) {
  const writeText = vi.fn(async () => {});
  vi.stubGlobal("ClipboardItem", FakeClipboardItem);
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: {
      write:
        write ??
        (async (items: FakeClipboardItem[]) => {
          for (const item of items) {
            const out: Record<string, string> = {};
            for (const [type, blob] of Object.entries(item.items)) out[type] = await (await blob).text();
            written.push(out);
          }
        }),
      writeText,
    },
  });
  return writeText;
}

const message = () => useUi.getState().message;

beforeEach(() => {
  written.length = 0;
  useVault.setState({
    vault: { root: "/vault", name: "Vault" },
    entries: ["Notes/Plan.md", "Notes/Target.md", "Images/pic.png", "Other.md"].map((path) => ({
      path,
      name: path.split("/").pop()!,
      is_dir: false,
      kind: null,
      size: 1,
      mtime: 1,
    })),
    aliases: [],
  });
  useWorkspace.setState({ buffers: { "Notes/Plan.md": buffer("Notes/Plan.md", NOTE) } });
  useUi.setState({ message: null });
  vi.spyOn(api, "read").mockResolvedValue({
    path: "Other.md",
    kind: "markdown",
    size: 1,
    mtime: 1,
    hash: "hash",
    review: null,
    content: "Saved **text**",
  });
  vi.spyOn(api, "importFile").mockResolvedValue({ path: "Notes/Plan.confluence.xml", hash: "h", review: null });
  vi.spyOn(useWorkspace.getState(), "open").mockResolvedValue(undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(navigator, "clipboard");
});

test("a note converts as open, with links resolved in the vault", async () => {
  const note = await noteForConfluence("Notes/Plan.md", "storage");
  expect(note.markdown).toBe(NOTE);
  expect(note.html).toContain('<ri:page ri:content-title="Target"/>');
  expect(note.html).toContain('<ri:attachment ri:filename="pic.png"/>');
  expect(note.attachments).toEqual(["pic.png"]);
  // A note that isn't open is read from disk.
  expect((await noteForConfluence("Other.md", "paste")).html).toBe("<p>Saved <strong>text</strong></p>");
  expect(api.read).toHaveBeenCalledWith("Other.md");
});

test("Copy for Confluence puts HTML and the Markdown on the clipboard", async () => {
  stubClipboard();
  await copyNoteForConfluence("Notes/Plan.md");
  expect(written).toHaveLength(1);
  expect(written[0]["text/html"]).toContain("<blockquote><p><strong>Careful</strong></p>");
  expect(written[0]["text/plain"]).toBe("# Plan\n> [!warning] Careful\n> See [[Target]] and ![[Images/pic.png]].\n");
  expect(message()).toEqual({
    text: "Copied for Confluence — paste into a Confluence page, then upload pic.png to it.",
    tone: "info",
  });

  useWorkspace.setState({ buffers: {} });
  await copyNoteForConfluence("Other.md");
  expect(message()?.text).toBe("Copied for Confluence — paste into a Confluence page.");
});

test("without the async clipboard, a copy event sets the HTML", async () => {
  vi.stubGlobal("ClipboardItem", undefined);
  const data = new Map<string, string>();
  const exec = vi.fn(() => {
    const event = new Event("copy", { cancelable: true }) as ClipboardEvent;
    Object.defineProperty(event, "clipboardData", { value: { setData: (t: string, v: string) => data.set(t, v) } });
    document.dispatchEvent(event);
    return true;
  });
  document.execCommand = exec;
  expect(await writeRichClipboard(Promise.resolve({ html: "<b>x</b>", text: "x" }))).toBe("rich");
  expect(data.get("text/html")).toBe("<b>x</b>");
  expect(data.get("text/plain")).toBe("x");
});

test("when HTML can't be copied, the Markdown is", async () => {
  const writeText = stubClipboard(async () => {
    throw new DOMException("No user gesture", "NotAllowedError");
  });
  document.execCommand = vi.fn(() => false);
  await copyNoteForConfluence("Notes/Plan.md");
  expect(writeText).toHaveBeenCalledWith(expect.stringContaining("# Plan"));
  expect(message()?.text).toBe("Copied as Markdown — paste into a Confluence page, then upload pic.png to it.");
});

test("a copy that can't happen says so", async () => {
  vi.stubGlobal("ClipboardItem", undefined);
  document.execCommand = vi.fn(() => {
    throw new Error("unsupported");
  });
  await copyNoteForConfluence("Notes/Plan.md");
  expect(message()).toEqual({
    text: "Couldn't copy for Confluence: The clipboard isn't available here.",
    tone: "error",
  });

  stubClipboard();
  vi.mocked(api.read).mockRejectedValueOnce(new Error("gone"));
  useWorkspace.setState({ buffers: {} });
  await copyNoteForConfluence("Missing.md");
  expect(message()).toEqual({ text: "Couldn't copy for Confluence: gone", tone: "error" });
});

test("Export for Confluence writes storage format beside the note and opens it", async () => {
  expect(await exportNoteForConfluence("Notes/Plan.md")).toBe("Notes/Plan.confluence.xml");
  const [path, bytes] = vi.mocked(api.importFile).mock.calls[0];
  expect(path).toBe("Notes/Plan.confluence.xml");
  const xml = new TextDecoder().decode(bytes);
  expect(xml).toContain('<ac:structured-macro ac:name="details">');
  expect(xml).toContain('<ac:structured-macro ac:name="note"><ac:parameter ac:name="title">Careful</ac:parameter>');
  expect(useWorkspace.getState().open).toHaveBeenCalledWith("Notes/Plan.confluence.xml", { newTab: true });
  expect(message()?.text).toBe(
    "Exported Plan.confluence.xml in Confluence storage format. Upload pic.png to the page as an attachment.",
  );
});

test("export names every attachment to upload, and reports failures", async () => {
  useWorkspace.setState({
    buffers: { "Root.md": buffer("Root.md", "![[a.png]] ![[b.png]] ![[c.pdf]] ![[d.png]]\n\n![[a.png]] ![[b.png]]") },
  });
  vi.mocked(api.importFile).mockResolvedValueOnce({ path: "Root.confluence 1.xml", hash: "h", review: null });
  await exportNoteForConfluence("Root.md");
  expect(vi.mocked(api.importFile).mock.calls[0][0]).toBe("Root.confluence.xml");
  expect(message()?.text).toBe(
    "Exported Root.confluence 1.xml in Confluence storage format. Upload its 4 files (a.png, b.png, c.pdf…) to the page as attachments.",
  );

  useWorkspace.setState({ buffers: { "Two.md": buffer("Two.md", "![[a.png]] ![[b.png]]") } });
  stubClipboard();
  await copyNoteForConfluence("Two.md");
  expect(message()?.text).toContain("then upload a.png and b.png to it.");

  vi.mocked(api.importFile).mockRejectedValueOnce(new Error("disk full"));
  expect(await exportNoteForConfluence("Root.md")).toBeNull();
  expect(message()).toEqual({ text: "Couldn't export for Confluence: disk full", tone: "error" });
});
