// User-level actions that touch both the vault tree and open tabs.

import { treeDragActive } from "./dragOut";
import { useUi } from "./state/ui";
import { useVault } from "./state/vault";
import { useWorkspace } from "./state/workspace";
import { displayName, kindOf } from "./ipc/kinds";
import { api, pickFolder } from "./ipc/api";
import { errorMessage } from "./ipc/types";
import { sessionGeneration, vaultOperation } from "./state/vaultSession";
import { prefs } from "./state/settings";
import { vaultPrefs } from "./state/vaultPreferences";
import { ensureDailyNote } from "./daily";
import { announceTrash, closeDeleted, tabsUnder } from "./trashUndo";
import { CALENDAR_TAB, isSpecialTab } from "./views/specialTabs";
import { isHiddenPath } from "./hidden";
import { leaveDraft } from "./state/drafts";
import { flushPendingEdits } from "./state/pendingEdits";
import { isNoteWindow, useNoteWindows } from "./noteWindow";
import { markdownLinkFor, wikiSafe } from "./links";
import { isSameOrInside, restBelow, baseName, joinPath, parentOf, topLevel, uniquePath } from "./paths";
import { msg, t, tc, tn } from "./i18n";

/** Folder for a new note, per Settings › "New notes go in". */
export function newNoteDir(): string {
  const configured = vaultPrefs();
  if (configured.new_note_location === "root") return "";
  if (configured.new_note_location === "folder") return configured.new_note_folder;
  const active = useWorkspace.getState().activePath();
  return active ? parentOf(active) : "";
}

export async function newNote(dir: string, name = "Untitled", newTab = true) {
  const root = useVault.getState().vault?.root;
  if (root) useUi.setState({ newNote: { dir, root, name, newTab }, menu: null, picker: null });
}

export async function newFileOfKind(dir: string, stem: string, ext: string, content: string) {
  const path = await useVault.getState().newFile(dir, stem, ext, content);
  if (path) await useWorkspace.getState().open(path, { newTab: true });
  return path;
}

export async function renamePath(from: string, to: string) {
  // The vault store remaps open tabs as soon as the move returns (see `useVault.rename`).
  return useVault.getState().rename(from, to);
}

/** Whether `path` can move into folder `dir` (not already there, not into itself). */
export function canMoveInto(path: string, dir: string): boolean {
  return restBelow(parentOf(path), dir) !== "" && !isSameOrInside(dir, path);
}

export async function moveInto(path: string, dir: string) {
  if (!canMoveInto(path, dir)) return;
  await renamePath(path, dir ? `${dir}/${baseName(path)}` : baseName(path));
}

/** Moves several files and folders into `dir`, one by one (links follow each move). */
export async function moveAllInto(paths: string[], dir: string) {
  const current = vaultOperation();
  // The tree is listed once, after the last move.
  await useVault.getState().batch(async () => {
    for (const p of topLevel(paths)) {
      // These are the old vault's paths: stop if another vault was opened meanwhile.
      if (!current()) return;
      await moveInto(p, dir);
    }
  });
}

/** "Move to…": pick a destination folder, then move `paths` there. */
export function pickFolderAndMove(paths: string[]) {
  const targets = topLevel(paths);
  const folders = useVault
    .getState()
    .entries.filter((e) => e.is_dir)
    .map((e) => e.path);
  const allowed = ["", ...folders].filter((d) => targets.some((p) => canMoveInto(p, d)));
  useUi.getState().openPicker({
    placeholder:
      targets.length === 1
        ? t("Move “{name}” to…", { name: displayName({ name: baseName(targets[0]), kind: kindOf(targets[0]) }) })
        : tn(targets.length, "Move {count} item to…", "Move {count} items to…"),
    items: allowed.map((d) => ({
      id: d,
      label: d ? baseName(d) : t("Vault root"),
      detail: d && parentOf(d) ? parentOf(d) : undefined,
    })),
    hint: tc("keyboard hint", "↵ move · esc cancel"),
    onPick: (item) => void moveAllInto(targets, item.id),
  });
}

/** Moves several items to the Trash after one confirmation. */
export async function deletePaths(paths: string[]) {
  const current = vaultOperation();
  const targets = topLevel(paths);
  if (targets.length === 0) return;
  if (targets.length === 1) {
    const e = useVault.getState().entries.find((x) => x.path === targets[0]);
    return deletePath(targets[0], e?.is_dir ?? false);
  }
  const ws = useWorkspace.getState();
  const under = (b: string) => targets.some((p) => isSameOrInside(b, p));
  const dirty = Object.values(ws.buffers).some((b) => b.dirty && under(b.path));
  const ok =
    !prefs().confirmTrash && !dirty
      ? true
      : await useUi.getState().ask({
          title: tn(targets.length, "Move {count} item to the Trash?", "Move {count} items to the Trash?"),
          body: `${t("They will be moved to the macOS Trash.")} ${dirty ? t("Some have unsaved changes, which will be lost.") : t("You can restore them from there.")}`,
          confirmLabel: t("Move to Trash"),
          danger: true,
        });
  if (!ok || !current()) return;
  // One deletion, so one Undo puts all of it back. A move that stopped partway comes back as what
  // went (`deleted`) and where it stopped: only the tabs of what went close, and Undo is for those.
  const open = tabsUnder(targets);
  const trashed = await useVault.getState().removeAll(targets);
  if (!trashed || !current()) return;
  const tabs = open.filter((tab) => trashed.deleted.some((p) => isSameOrInside(tab, p)));
  for (const p of trashed.deleted) closeDeleted(p);
  useVault.getState().clearSelection();
  announceTrash(trashed, tabs);
}

/** Copies a file next to itself as "Name 1.ext" and starts renaming the copy. */
export async function duplicatePath(path: string) {
  const name = baseName(path);
  const ext = name.toLowerCase().endsWith(".vl.json")
    ? "vl.json"
    : name.includes(".")
      ? name.slice(name.lastIndexOf(".") + 1)
      : "";
  const stem = ext ? name.slice(0, -(ext.length + 1)) : name;
  const vault = useVault.getState();
  const current = vaultOperation();
  const target = uniquePath(new Set(vault.entries.map((e) => e.path.toLowerCase())), parentOf(path), stem, ext);
  try {
    await api.copy(path, target);
    if (!current()) return;
    await vault.refresh();
    if (!current()) return;
    vault.setSelection([target]);
    vault.setRenaming(target);
  } catch (e) {
    if (current()) vault.setError(errorMessage(e));
  }
}

/**
 * The shortest `[[link]]` that resolves to `path`: the bare name unless another file shares it. A name
 * `[[…]]` can't hold (`#`, `^`, `|`, brackets) and the Markdown link style get a relative Markdown link.
 */
export function wikilinkFor(path: string, from = useWorkspace.getState().activePath() ?? ""): string {
  if (vaultPrefs().link_style === "markdown") return markdownLinkFor(baseName(path).replace(/\.md$/i, ""), path, from);
  const name = baseName(path);
  const md = kindOf(path) === "markdown";
  const bare = md ? name.replace(/\.(md|markdown)$/i, "") : name;
  const clash = useVault
    .getState()
    .entries.some((e) => !e.is_dir && e.path !== path && e.name.toLowerCase() === name.toLowerCase());
  const target = clash ? (md ? path.replace(/\.(md|markdown)$/i, "") : path) : bare;
  return wikiSafe(target) ? `[[${target}]]` : markdownLinkFor(bare, path, from);
}

export async function copyText(text: string) {
  try {
    await navigator.clipboard.writeText(text);
  } catch (e) {
    useVault.getState().setError(t("Couldn't copy to the clipboard: {error}", { error: errorMessage(e) }));
  }
}

/** Selects and reveals `path`. Automatic tracking preserves the sidebar's visibility and destination. */
export function revealInTree(path: string, { showSidebar = true }: { showSidebar?: boolean } = {}) {
  const vault = useVault.getState();
  vault.revealParents(path);
  vault.setSelection([path]);
  if (showSidebar) useUi.getState().setSidebarTab("files");
  requestAnimationFrame(() =>
    requestAnimationFrame(() =>
      document.querySelector(`[data-path="${CSS.escape(path)}"]`)?.scrollIntoView({ block: "nearest" }),
    ),
  );
}

/** Expands or collapses a folder and every folder inside it. */
export function setExpandedDeep(dir: string, open: boolean) {
  const vault = useVault.getState();
  const expanded = new Set(vault.expanded);
  for (const e of vault.entries) {
    if (e.is_dir && isSameOrInside(e.path, dir)) {
      if (open) expanded.add(e.path);
      else expanded.delete(e.path);
    }
  }
  useVault.setState({ expanded });
}

/** Opens a file in a new pane to the right of the focused one. */
export async function openToTheRight(path: string) {
  const ws = useWorkspace.getState();
  ws.split("row");
  await useWorkspace.getState().open(path);
}

export async function openVaultFolder(isCurrent: () => boolean = () => true) {
  if (!isCurrent()) return;
  const path = await pickFolder();
  if (path && isCurrent()) await useVault.getState().openVault(path);
}

/** Asks where and under which name, then creates and opens a new, empty vault. */
export async function createVault(isCurrent: () => boolean = () => true) {
  if (!isCurrent()) return;
  try {
    const parent = await pickFolder(t("Choose where to create the new vault"));
    if (!parent || !isCurrent()) return;
    const name = await useUi
      .getState()
      .askText({ title: t("Name of the new vault"), value: "", placeholder: t("My vault") });
    if (!name?.trim() || !isCurrent()) return;
    const vault = await api.createVault(parent, name.trim());
    if (isCurrent()) await useVault.getState().openVault(vault.root);
  } catch (cause) {
    if (isCurrent()) useVault.getState().setError(errorMessage(cause));
  }
}

export async function deletePath(path: string, isDir: boolean) {
  const current = vaultOperation();
  const ws = useWorkspace.getState();
  const dirty = Object.values(ws.buffers).some((b) => b.dirty && isSameOrInside(b.path, path));
  const ok =
    !prefs().confirmTrash && !dirty
      ? true
      : await useUi.getState().ask({
          title: t("Move “{name}” to the Trash?", {
            name: isDir ? baseName(path) : displayName({ name: baseName(path), kind: kindOf(path) }),
          }),
          body: `${isDir ? t("The folder and everything in it will be moved to the macOS Trash.") : t("The file will be moved to the macOS Trash.")} ${dirty ? t("It has unsaved changes, which will be lost.") : t("You can restore it from there.")}`,
          confirmLabel: t("Move to Trash"),
          danger: true,
        });
  if (!ok || !current()) return;
  const tabs = tabsUnder([path]);
  const trashed = await useVault.getState().remove(path);
  if (!trashed || !current()) return;
  closeDeleted(path);
  // A note window that deleted its note closes with it: the main window says so and offers the
  // Undo (the host hands it the deletion, see `close_note_window`).
  if (!isNoteWindow()) announceTrash(trashed, tabs);
}

const CHART_TEMPLATE = JSON.stringify(
  {
    $schema: "https://vega.github.io/schema/vega-lite/v5.json",
    // i18n-ignore: written into the new chart file (content stays English)
    description: "Edit the data or point data.url at a CSV/JSON file in the vault.",
    data: {
      values: [
        { item: "A", value: 28 },
        { item: "B", value: 55 },
        { item: "C", value: 43 },
      ],
    },
    mark: "bar",
    encoding: { x: { field: "item", type: "nominal" }, y: { field: "value", type: "quantitative" } },
  },
  null,
  2,
);

const GRAPH_TEMPLATE = `digraph G {
  rankdir=LR;
  node [shape=box, style=rounded];
  Idea -> Draft -> Review -> Published;
  Review -> Draft [label="changes"];
}
`;

/** "New …" commands for every kind of file Mosaic can create. */
export const NEW_KINDS = [
  { label: msg("New note"), stem: "Untitled", ext: "md", content: "" },
  // Canvases are created from a diagram template (Blank first).
  { label: msg("New diagram…"), stem: "Diagram", ext: "canvas", content: "" },
  { label: msg("New drawing"), stem: "Drawing", ext: "excalidraw", content: "" },
  { label: msg("New chart"), stem: "Chart", ext: "vl.json", content: CHART_TEMPLATE },
  { label: msg("New graph (Graphviz)"), stem: "Graph", ext: "dot", content: GRAPH_TEMPLATE },
] as const;

export async function newOfKind(dir: string, kind: (typeof NEW_KINDS)[number]) {
  if (kind.ext === "md") return newNote(dir);
  if (kind.ext === "canvas") return newDiagram(dir);
  const { EMPTY_DRAWING } = await import("./viewers/ExcalidrawEditor");
  const path = await newFileOfKind(dir, kind.stem, kind.ext, kind.ext === "excalidraw" ? EMPTY_DRAWING : kind.content);
  if (path) useVault.getState().setRenaming(path);
}

/**
 * Opens a day's daily note (default today), creating it from the template if needed. For today,
 * the unfinished tasks of the last daily note move into it first (see `ensureDailyNote`).
 */
export async function openDailyNote(d = new Date(), opts: { newTab?: boolean } = {}) {
  if (!vaultPrefs().daily_notes_enabled) return;
  const vault = useVault.getState();
  const current = vaultOperation();
  try {
    const path = await ensureDailyNote(d, { prefs: vaultPrefs(), entries: vault.entries, warn: vault.setError });
    if (!current()) return;
    await useWorkspace.getState().open(path, { newTab: opts.newTab ?? false });
  } catch (e) {
    // An offline vault, a daily folder or template that can't be used: say so instead of doing nothing.
    if (current())
      useVault.getState().setError(t("Today's note couldn't be opened: {error}", { error: errorMessage(e) }));
  }
}

/** Opens the calendar tab (or shows it if it's open). */
export function openCalendar() {
  void useWorkspace.getState().open(CALENDAR_TAB, { newTab: true });
}

/** A canvas with one file card per file, on a grid of three columns, in selection order. */
export function canvasOfFiles(files: string[], id: () => string): string {
  const cols = Math.min(3, files.length);
  const nodes = files.map((file, i) => ({
    id: id(),
    type: "file",
    file,
    x: (i % cols) * 340,
    y: Math.floor(i / cols) * 280,
    width: 300,
    height: 240,
  }));
  return JSON.stringify({ nodes, edges: [] }, null, "\t");
}

/** "New canvas from selection": the selected files as cards, next to the first one. */
export async function canvasFromFiles(files: string[]) {
  const { newId } = await import("./viewers/canvas/jsonCanvas");
  const path = await newFileOfKind(parentOf(files[0]), "Canvas", "canvas", canvasOfFiles(files, newId));
  if (path) useVault.getState().setRenaming(path);
}

/** "New diagram…": pick a template, then create it in `dir` and start renaming it. */
export async function newDiagram(dir: string) {
  const { DIAGRAM_TEMPLATES } = await import("./diagrams/templates");
  useUi.getState().openPicker({
    placeholder: t("New diagram from…"),
    items: DIAGRAM_TEMPLATES.map((template) => ({
      id: template.id,
      label: t(template.label),
      detail: t(template.detail),
    })),
    hint: tc("keyboard hint", "↵ create · esc cancel"),
    onPick: (item) => {
      const template = DIAGRAM_TEMPLATES.find((x) => x.id === item.id)!;
      void newFileOfKind(dir, template.stem, "canvas", template.content).then(
        (path) => path && useVault.getState().setRenaming(path),
      );
    },
  });
}

/** Whether a drag carries files from Finder (as opposed to a drag from the tree or of text). A tree
 * drag back from outside the window may still carry its own files (see dragOut.ts): never Finder's. */
export function isFinderDrag(dt: DataTransfer): boolean {
  return dt.types.includes("Files") && !treeDragActive();
}

/** Dropped Finder items. Must be called during the drop event itself: the DataTransfer is emptied once it returns. */
export function droppedItems(dt: DataTransfer): (FileSystemEntry | File)[] {
  const entries = [...dt.items].filter((i) => i.kind === "file").map((i) => i.webkitGetAsEntry?.() ?? i.getAsFile());
  return entries.every(Boolean) && entries.length ? (entries as (FileSystemEntry | File)[]) : [...dt.files];
}

const entryFile = (e: FileSystemFileEntry) => new Promise<File>((ok, fail) => e.file(ok, fail));
const readBatch = (r: FileSystemDirectoryReader) =>
  new Promise<FileSystemEntry[]>((ok, fail) => r.readEntries(ok, fail));

/**
 * Copies files and folders dropped from Finder into `dir`. Taken names get " 1", " 2"… (nothing is
 * overwritten); hidden files such as .DS_Store are skipped. Returns the vault paths of the top-level items.
 */
export async function importDropped(items: (FileSystemEntry | File)[], dir: string): Promise<string[]> {
  const vault = useVault.getState();
  const current = vaultOperation();
  // Every file goes to the vault it was dropped on; the host refuses the rest after a switch.
  const generation = sessionGeneration();
  const existing = new Set(vault.entries.map((e) => e.path.toLowerCase()));
  const importOne = async (item: FileSystemEntry | File, into: string, top: boolean): Promise<string | null> => {
    if (item.name.startsWith(".")) return null;
    if (item instanceof File || item.isFile) {
      const file = item instanceof File ? item : await entryFile(item as FileSystemFileEntry);
      const bytes = new Uint8Array(await file.arrayBuffer());
      return (await api.importFile(joinPath(into, file.name), bytes, generation)).path;
    }
    // Only top-level folders can clash with what's already there; their contents land in a fresh folder.
    const folder = top ? uniquePath(existing, into, item.name, "") : joinPath(into, item.name);
    await api.mkdir(folder, generation);
    const reader = (item as FileSystemDirectoryEntry).createReader();
    for (let batch = await readBatch(reader); batch.length; batch = await readBatch(reader)) {
      for (const child of batch) await importOne(child, folder, false);
    }
    return folder;
  };
  const out: string[] = [];
  try {
    for (const item of items) {
      const p = await importOne(item, dir, true);
      if (p) out.push(p);
    }
  } catch (e) {
    if (current()) vault.setError(errorMessage(e));
  }
  if (!current()) return [];
  await vault.refresh();
  if (dir) vault.toggle(dir, true);
  if (out.length) vault.setSelection(out);
  return out;
}

/** Text that embeds (images, PDFs, audio, video) or links (anything else) each imported file in a note. */
export function embedsFor(paths: string[], from?: string): string {
  return paths
    .map((p) => (["image", "pdf", "audio", "video"].includes(kindOf(p)) ? "!" : "") + wikilinkFor(p, from))
    .join("\n");
}

/** Whether `path` can have a window of its own: a file of the vault, not a view (the Board, the
 *  graph) and not a hidden file, which is only ever shown read-only in a tab. */
export const canOpenInNewWindow = (path: string | null | undefined): path is string =>
  !!path && !isSpecialTab(path) && !isHiddenPath(path);

/**
 * "Open in New Window": moves `path` out of the tabs into a window of its own
 * (src-tauri/src/note_windows.rs), or brings the window it already has to the front. The note is
 * saved first, as when its tab closes, because the new window has its own buffer and reads the
 * file from disk. A note that can't be saved (a conflict, an error) stays in its tab.
 */
export async function moveToNewWindow(path: string) {
  if (!canOpenInNewWindow(path)) return;
  const current = vaultOperation();
  const workspace = useWorkspace.getState;
  if (!(await leaveDraft(path)) || !current()) return;
  flushPendingEdits();
  // Typing during a save leaves the buffer unsaved again: saved once more, a few times at most.
  for (let attempt = 0; attempt < 3; attempt++) {
    const buffer = workspace().buffers[path];
    if (!buffer?.dirty || buffer.readOnly || buffer.conflict || buffer.error || buffer.deleted) break;
    await workspace().save(path);
    if (!current()) return;
  }
  if (workspace().buffers[path]?.dirty) {
    useUi.getState().showMessage({
      tone: "error",
      text: t("“{name}” has changes that aren't saved yet, so it stays in its tab.", { name: baseName(path) }),
    });
    return;
  }
  try {
    const paths = await api.openNoteWindow(path);
    if (!current()) return;
    useNoteWindows.setState({ paths });
  } catch (e) {
    if (current()) useVault.getState().setError(errorMessage(e));
    return;
  }
  // The tab leaves every pane that shows it. Typing that slipped in meanwhile is saved by closing
  // it, and the new window, whose buffer is clean, reloads.
  for (const pane of workspace().panes) if (pane.tabs.includes(path)) workspace().closeTab(pane.id, path);
}
