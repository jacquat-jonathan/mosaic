import { useMemo, useRef, useEffect, useState, type DragEvent, type KeyboardEvent, type MouseEvent } from "react";
import {
  Bookmark,
  FilePlus,
  FolderPlus,
  Shapes,
  ChevronsDownUp,
  CalendarDays,
  ChevronRight,
  File,
  FileCode,
  FileImage,
  FileMusic,
  FileVideoCamera,
  FileJson,
  FileSpreadsheet,
  FileText,
  LayoutDashboard,
  PenTool,
  Globe,
  Network,
} from "lucide-react";
import { errorMessage, type Entry, type FileKind } from "../ipc/types";
import { useVault } from "../state/vault";
import { parentOf } from "../paths";
import { useWorkspace } from "../state/workspace";
import { showMenuWhenReady, useUi, type MenuItem } from "../state/ui";
import { runWorkflowItem } from "../state/runOn";
import {
  canMoveInto,
  copyText,
  deletePath,
  deletePaths,
  droppedItems,
  duplicatePath,
  importDropped,
  isFinderDrag,
  moveAllInto,
  moveToNewWindow,
  NEW_KINDS,
  canvasFromFiles,
  newNote,
  newNoteDir,
  openDailyNote,
  newOfKind,
  openToTheRight,
  pickFolderAndMove,
  renamePath,
  setExpandedDeep,
  wikilinkFor,
} from "../actions";
import { api, openInDefaultApp, revealInFinder } from "../ipc/api";
import { shortcutOf } from "../commands";
import { displayName, kindOf } from "../ipc/kinds";
import { copyNoteForConfluence, exportNoteForConfluence } from "../export/confluenceNote";
import { endTreeDrag, startTreeDrag, treeDragActive } from "../dragOut";
import { saveVaultPreferences, useVaultPreferences } from "../state/vaultPreferences";
import { isQuietAttachment } from "../attachments";
import { isHiddenPath } from "../hidden";
import { treeAutoScrollStep } from "./treeAutoScroll";
import { markOnce } from "../perfMarks";
import { undoLastTrash } from "../trashUndo";

import { FOLDER_COLOR_OPTIONS, IconButton } from "../design-system/components";
import { DesignSystemScope } from "./DesignSystemScope";
import "./fileTree.css";
import { t, tc, tn } from "../i18n";

const DRAG_TYPE = "application/x-mosaic-path";

export function kindIcon(kind: FileKind | null, size = 15) {
  const p = { size, strokeWidth: 1.75 };
  switch (kind) {
    case "markdown":
      return <FileText {...p} />;
    case "canvas":
      return <LayoutDashboard {...p} />;
    case "excalidraw":
      return <PenTool {...p} />;
    case "html":
      return <Globe {...p} />;
    case "image":
      return <FileImage {...p} />;
    case "audio":
      return <FileMusic {...p} />;
    case "video":
      return <FileVideoCamera {...p} />;
    case "csv":
      return <FileSpreadsheet {...p} />;
    case "json":
    case "yaml":
      return <FileJson {...p} />;
    case "graphviz":
      return <Network {...p} />;
    case "code":
      return <FileCode {...p} />;
    default:
      return <File {...p} />;
  }
}

export { displayName };

/** A drag from the tree, even one whose own data is hidden by the files it carries back from outside. */
const isTreeDrag = (dt: DataTransfer) => dt.types.includes(DRAG_TYPE) || treeDragActive();

/** Paths being dragged from the tree (the drag data can't be read during dragover). */
let dragging: string[] = [];
const OPEN_ON_HOVER_MS = 600;

export function FileTreeToolbar() {
  const dailyNotes = useVaultPreferences((s) => s.value.daily_notes_enabled);
  return (
    <DesignSystemScope className="tree-toolbar" role="toolbar" aria-label={t("Files actions")}>
      <IconButton
        label={t("New note")}
        title={t("New note ({shortcut})", { shortcut: shortcutOf("new-note") })}
        onClick={() => void newNote(newNoteDir())}
      >
        <FilePlus aria-hidden="true" />
      </IconButton>
      <IconButton
        label={t("New…")}
        title={t("New diagram, drawing, chart or graph")}
        onClick={(e) => {
          const r = e.currentTarget.getBoundingClientRect();
          useUi.getState().showMenu(
            r.left,
            r.bottom + 4,
            NEW_KINDS.map((k) => ({ label: k.label, action: () => void newOfKind("", k) })),
            e.currentTarget,
          );
        }}
      >
        <Shapes aria-hidden="true" />
      </IconButton>
      <IconButton
        label={t("New folder")}
        title={t("New folder ({shortcut})", { shortcut: shortcutOf("new-folder") })}
        onClick={() => void useVault.getState().newFolder("")}
      >
        <FolderPlus aria-hidden="true" />
      </IconButton>
      {dailyNotes && (
        <IconButton
          label={t("Today's note")}
          title={t("Open today's daily note ({shortcut})", { shortcut: shortcutOf("daily-note") })}
          onClick={() => void openDailyNote()}
        >
          <CalendarDays aria-hidden="true" />
        </IconButton>
      )}
      <span className="spacer" />
      <IconButton
        label={t("Collapse all folders")}
        title={t("Collapse all folders")}
        onClick={() => useVault.setState({ expanded: new Set() })}
      >
        <ChevronsDownUp aria-hidden="true" />
      </IconButton>
    </DesignSystemScope>
  );
}

/** Siblings as the core lists them: folders first, then case-insensitively by name. */
const byTreeOrder = (a: Entry, b: Entry) => {
  if (a.is_dir !== b.is_dir) return a.is_dir ? -1 : 1;
  const x = a.name.toLowerCase(),
    y = b.name.toLowerCase();
  return x < y ? -1 : x > y ? 1 : 0;
};

/** A hidden row takes no drops: nothing can be moved or imported into a hidden folder. */
const NO_DROP = {
  onDragOver: (ev: DragEvent) => ev.stopPropagation(),
  onDrop: (ev: DragEvent) => ev.stopPropagation(),
};

/** Hidden paths are view-only (see hidden.ts): moves, renames and deletes leave them out. */
const changeable = (paths: string[]) => paths.filter((p) => !isHiddenPath(p));

export function FileTree() {
  const entries = useVault((s) => s.entries);
  const hiddenEntries = useVault((s) => s.hiddenEntries);
  const expanded = useVault((s) => s.expanded);
  const showAttachments = useVaultPreferences((s) => s.value.show_attachments_in_tree);
  const showHidden = useVaultPreferences((s) => !!s.value.show_hidden_files);
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const hoverTimer = useRef<{ dir: string; t: ReturnType<typeof setTimeout> } | null>(null);
  const treeRef = useRef<HTMLDivElement>(null);
  const scrollFrame = useRef<number | null>(null);
  const scrollStep = useRef(0);

  const stopAutoScroll = () => {
    scrollStep.current = 0;
    if (scrollFrame.current !== null) cancelAnimationFrame(scrollFrame.current);
    scrollFrame.current = null;
  };

  const autoScrollFrame = () => {
    scrollFrame.current = null;
    const tree = treeRef.current;
    const step = scrollStep.current;
    if (!tree || step === 0) return;
    const before = tree.scrollTop;
    tree.scrollTop += step;
    // A fresh dragover will restart the loop if content grows after reaching an edge.
    if (tree.scrollTop === before) return;
    scrollFrame.current = requestAnimationFrame(autoScrollFrame);
  };

  const updateAutoScroll = (clientY: number) => {
    const tree = treeRef.current;
    if (!tree) return;
    const bounds = tree.getBoundingClientRect();
    scrollStep.current = treeAutoScrollStep(clientY, bounds.top, bounds.bottom);
    if (scrollStep.current === 0) return stopAutoScroll();
    if (scrollFrame.current === null) scrollFrame.current = requestAnimationFrame(autoScrollFrame);
  };

  useEffect(
    () => () => {
      scrollStep.current = 0;
      if (scrollFrame.current !== null) cancelAnimationFrame(scrollFrame.current);
      scrollFrame.current = null;
    },
    [],
  );

  const children = useMemo(() => {
    const map = new Map<string, Entry[]>();
    const hidden = showHidden ? hiddenEntries : [];
    for (const e of hidden.length ? [...entries, ...hidden] : entries) {
      if (!showAttachments && isQuietAttachment(e)) continue;
      const parent = parentOf(e.path);
      if (!map.has(parent)) map.set(parent, []);
      map.get(parent)!.push(e);
    }
    // Hidden entries come from a separate list, so put them in their place among their siblings.
    if (hidden.length) for (const siblings of map.values()) siblings.sort(byTreeOrder);
    return map;
  }, [entries, hiddenEntries, showAttachments, showHidden]);

  const rows: { entry: Entry; depth: number }[] = [];
  const walk = (dir: string, depth: number) => {
    for (const e of children.get(dir) ?? []) {
      rows.push({ entry: e, depth });
      if (e.is_dir && expanded.has(e.path)) walk(e.path, depth + 1);
    }
  };
  walk("", 0);
  const order = rows.map((r) => r.entry.path);

  const hasRows = rows.length > 0;
  useEffect(() => {
    if (hasRows) markOnce("mosaic:tree-ready");
  }, [hasRows]);

  const onRootMenu = (ev: MouseEvent) => {
    if (ev.target !== ev.currentTarget) return;
    ev.preventDefault();
    useVault.getState().clearSelection();
    useUi
      .getState()
      .showMenu(ev.clientX, ev.clientY, [
        ...newItems(""),
        { label: "", separator: true },
        { label: t("Collapse all"), action: () => useVault.setState({ expanded: new Set() }) },
        { label: t("Reveal vault in Finder"), action: () => void revealInFinder("") },
      ]);
  };

  const cancelHover = () => {
    if (hoverTimer.current) clearTimeout(hoverTimer.current.t);
    hoverTimer.current = null;
  };

  const drop = (dir: string, openOnHover = false) => ({
    onDragOver: (ev: DragEvent) => {
      const finder = isFinderDrag(ev.dataTransfer);
      if (!finder && !isTreeDrag(ev.dataTransfer)) return;
      ev.stopPropagation();
      if (!finder && !dragging.some((p) => canMoveInto(p, dir))) {
        ev.dataTransfer.dropEffect = "none";
        setDropTarget(null);
        return;
      }
      ev.preventDefault();
      ev.dataTransfer.dropEffect = finder ? "copy" : "move";
      setDropTarget(dir);
      if (openOnHover && hoverTimer.current?.dir !== dir) {
        cancelHover();
        hoverTimer.current = { dir, t: setTimeout(() => useVault.getState().toggle(dir, true), OPEN_ON_HOVER_MS) };
      }
    },
    onDragLeave: () => {
      setDropTarget((t) => (t === dir ? null : t));
      if (hoverTimer.current?.dir === dir) cancelHover();
    },
    onDrop: (ev: DragEvent) => {
      ev.preventDefault();
      ev.stopPropagation();
      stopAutoScroll();
      setDropTarget(null);
      cancelHover();
      if (isFinderDrag(ev.dataTransfer)) {
        // Like a new note: the (first) dropped file opens; everything dropped stays selected.
        void importDropped(droppedItems(ev.dataTransfer), dir).then((paths) => {
          const dirs = new Set(
            useVault
              .getState()
              .entries.filter((e) => e.is_dir)
              .map((e) => e.path),
          );
          const file = paths.find((p) => !dirs.has(p));
          if (file) void useWorkspace.getState().open(file, { newTab: true });
        });
        return;
      }
      const paths = dragging;
      dragging = [];
      if (paths.length) void moveAllInto(paths, dir);
    },
  });

  const onKeyDown = (ev: KeyboardEvent) => {
    if ((ev.target as HTMLElement).tagName === "INPUT") return;
    const vault = useVault.getState();
    const sel = [...vault.selected];
    if (ev.key === "Escape") vault.clearSelection();
    else if (ev.key === "Backspace" && ev.metaKey && changeable(sel).length) void deletePaths(changeable(sel));
    // ⌘Z here undoes the last move to the Trash (nothing else in the tree is undoable).
    else if (ev.key.toLowerCase() === "z" && (ev.metaKey || ev.ctrlKey) && !ev.shiftKey && !ev.altKey) {
      if (!undoLastTrash()) return;
    } else if (ev.key === "Enter" && sel.length === 1 && changeable(sel).length) vault.setRenaming(sel[0]);
    else if (ev.key === "a" && ev.metaKey) vault.setSelection(order);
    else if (ev.key === "ArrowDown" || ev.key === "ArrowUp") {
      // ⇧ extends the selection from the anchor; plain arrows move a single selection.
      const next = vault.step(ev.key === "ArrowDown" ? 1 : -1, ev.shiftKey, order);
      if (!next) return;
      document.querySelector(`[data-path="${CSS.escape(next)}"]`)?.scrollIntoView({ block: "nearest" });
    } else return;
    ev.preventDefault();
  };

  return (
    <DesignSystemScope className="files-panel">
      <div
        ref={treeRef}
        className={`tree ${dropTarget === "" ? "drop" : ""}`}
        role="tree"
        aria-label={t("Files")}
        aria-multiselectable="true"
        tabIndex={0}
        onKeyDown={onKeyDown}
        onClick={(ev) => ev.target === ev.currentTarget && useVault.getState().clearSelection()}
        onContextMenu={onRootMenu}
        onDragOverCapture={(ev) => {
          const finder = isFinderDrag(ev.dataTransfer);
          if (finder || isTreeDrag(ev.dataTransfer)) updateAutoScroll(ev.clientY);
          else stopAutoScroll();
        }}
        onDragLeaveCapture={(ev) => {
          if (!ev.currentTarget.contains(ev.relatedTarget as Node | null)) stopAutoScroll();
        }}
        onDropCapture={stopAutoScroll}
        onDragEnd={() => {
          dragging = [];
          endTreeDrag();
          stopAutoScroll();
          setDropTarget(null);
          cancelHover();
        }}
        {...drop("")}
      >
        {rows.map(({ entry, depth }) => (
          <TreeRow
            key={entry.path}
            entry={entry}
            depth={depth}
            open={expanded.has(entry.path)}
            order={order}
            dropping={dropTarget === entry.path}
            dropProps={
              isHiddenPath(entry.path)
                ? NO_DROP
                : entry.is_dir
                  ? drop(entry.path, !expanded.has(entry.path))
                  : drop(parentOf(entry.path))
            }
          />
        ))}
        {rows.length === 0 && (
          <p className="tree-empty">{t("This vault is empty. Use New note or right-click to create one.")}</p>
        )}
      </div>
    </DesignSystemScope>
  );
}

/** "New note / canvas / … / folder" inside `dir`. */
function newItems(dir: string): MenuItem[] {
  return [
    { label: t("New note"), shortcut: shortcutOf("new-note"), action: () => void newNote(dir) },
    {
      label: t("New"),
      children: [
        ...NEW_KINDS.filter((k) => k.ext !== "md").map((k) => ({
          label: k.label.replace(/^New /, ""),
          action: () => void newOfKind(dir, k),
        })),
      ],
    },
    {
      label: t("New folder"),
      shortcut: shortcutOf("new-folder"),
      action: () => void useVault.getState().newFolder(dir),
    },
  ];
}

function copyItems(entry: Entry): MenuItem {
  return {
    label: t("Copy"),
    children: [
      ...(entry.is_dir
        ? []
        : [
            {
              label: t("Wikilink"),
              detail: wikilinkFor(entry.path),
              action: () => void copyText(wikilinkFor(entry.path)),
            },
          ]),
      { label: t("Vault path"), detail: entry.path, action: () => void copyText(entry.path) },
      { label: t("Absolute path"), action: () => void api.absolutePath(entry.path).then(copyText) },
    ],
  };
}

async function folderTemplateMenu(folder: string): Promise<MenuItem> {
  try {
    const effective = (await api.templates(`${folder}/Untitled.md`)).default;
    const source =
      effective.rule_folder === null
        ? t("No assigned folder default")
        : effective.rule_folder
          ? t("Default from {folder}", { folder: effective.rule_folder })
          : t("Default from vault root");
    return {
      label: t("Default template"),
      detail: effective.template ?? tc("blank note template", "Blank"),
      children: [
        { label: effective.template ?? tc("blank note template", "Blank"), detail: source, disabled: true },
        ...(effective.template
          ? [
              {
                label: t("Edit template"),
                detail: effective.template,
                action: () => void useWorkspace.getState().open(effective.template!, { newTab: true }),
              },
            ]
          : []),
        { label: t("Change default…"), action: () => useUi.getState().openSettings("templates") },
      ],
    };
  } catch {
    return {
      label: t("Default template…"),
      detail: t("Open template settings"),
      action: () => useUi.getState().openSettings("templates"),
    };
  }
}

async function setFolderColor(path: string, color: string) {
  // Build from the latest preferences, not the ones seen when the menu opened.
  const next = { ...useVaultPreferences.getState().value.folder_colors };
  if (color) next[path] = color;
  else delete next[path];
  try {
    await saveVaultPreferences({ folder_colors: next });
  } catch (e) {
    useVault.getState().setError(t("Couldn't save the folder color: {error}", { error: errorMessage(e) }));
  }
}

function folderColorMenu(path: string): MenuItem {
  const current = useVaultPreferences.getState().value.folder_colors[path] ?? "";
  const shown = FOLDER_COLOR_OPTIONS.find((option) => option.value === current);
  return {
    label: t("Color"),
    detail: !current ? t("No color") : shown ? t(shown.label) : current,
    children: FOLDER_COLOR_OPTIONS.map((option) => ({
      label: option.value ? t(option.label) : t("No color"),
      checked: option.value === current,
      action: () => void setFolderColor(path, option.value),
    })),
  };
}

/** The menu of a hidden file or folder: view-only, so nothing that changes it (see hidden.ts). */
function hiddenMenu(entry: Entry): MenuItem[] {
  const ws = useWorkspace.getState();
  return entry.is_dir
    ? [
        { label: t("Expand all"), action: () => setExpandedDeep(entry.path, true) },
        { label: t("Collapse all"), action: () => setExpandedDeep(entry.path, false) },
        { label: "", separator: true },
        { label: t("Copy vault path"), detail: entry.path, action: () => void copyText(entry.path) },
      ]
    : [
        { label: t("Open in new tab"), shortcut: "⌥-click", action: () => void ws.open(entry.path, { newTab: true }) },
        { label: t("Open to the right"), action: () => void openToTheRight(entry.path) },
        { label: "", separator: true },
        { label: t("Copy vault path"), detail: entry.path, action: () => void copyText(entry.path) },
      ];
}

async function singleMenu(entry: Entry): Promise<MenuItem[]> {
  if (isHiddenPath(entry.path)) return hiddenMenu(entry);
  const vault = useVault.getState();
  const bookmarked = vault.bookmarks.includes(entry.path);
  const dir = entry.is_dir ? entry.path : parentOf(entry.path);
  const ws = useWorkspace.getState();
  const template = entry.is_dir ? await folderTemplateMenu(entry.path) : null;
  const markdown = !entry.is_dir && kindOf(entry.path) === "markdown";
  const runWorkflow = markdown ? await runWorkflowItem({ kind: "note", path: entry.path }) : null;
  return [
    ...(entry.is_dir
      ? [
          ...newItems(dir),
          { label: "", separator: true },
          { label: t("Expand all"), action: () => setExpandedDeep(entry.path, true) },
          { label: t("Collapse all"), action: () => setExpandedDeep(entry.path, false) },
          template!,
          folderColorMenu(entry.path),
        ]
      : [
          {
            label: t("Open in new tab"),
            shortcut: "⌥-click",
            action: () => void ws.open(entry.path, { newTab: true }),
          },
          { label: t("Open to the right"), action: () => void openToTheRight(entry.path) },
          { label: t("Open in New Window"), action: () => void moveToNewWindow(entry.path) },
          { label: t("Open in default app"), action: () => void openInDefaultApp(entry.path) },
          { label: t("File history…"), action: () => useUi.getState().openHistory(entry.path) },
          ...(markdown
            ? [
                {
                  label: t("Export"),
                  children: [
                    {
                      label: t("As HTML file"),
                      action: () => void import("../export/note").then((m) => m.exportNoteHtml(entry.path)),
                    },
                    {
                      label: t("As PDF (print)…"),
                      action: () => void import("../export/note").then((m) => m.printNote(entry.path)),
                    },
                    { label: "", separator: true },
                    // Not imported on demand: the clipboard write must start during the click.
                    { label: t("Copy for Confluence"), action: () => void copyNoteForConfluence(entry.path) },
                    {
                      label: t("As Confluence storage format"),
                      action: () => void exportNoteForConfluence(entry.path),
                    },
                  ],
                },
                runWorkflow!,
              ]
            : []),
          { label: "", separator: true },
          ...newItems(dir),
        ]),
    { label: "", separator: true },
    { label: bookmarked ? t("Remove bookmark") : t("Bookmark"), action: () => void vault.toggleBookmark(entry.path) },
    copyItems(entry),
    { label: t("Reveal in Finder"), action: () => void revealInFinder(entry.path) },
    { label: "", separator: true },
    { label: t("Rename"), shortcut: "↵", action: () => vault.setRenaming(entry.path) },
    ...(entry.is_dir ? [] : [{ label: t("Duplicate"), action: () => void duplicatePath(entry.path) }]),
    { label: t("Move to…"), action: () => pickFolderAndMove([entry.path]) },
    { label: "", separator: true },
    {
      label: t("Move to Trash"),
      shortcut: "⌘⌫",
      danger: true,
      action: () => void deletePath(entry.path, entry.is_dir),
    },
  ];
}

function multiMenu(paths: string[]): MenuItem[] {
  const vault = useVault.getState();
  const byPath = new Map(vault.entries.map((e) => [e.path, e]));
  const files = paths.filter((p) => byPath.get(p) && !byPath.get(p)!.is_dir);
  const allBookmarked = paths.every((p) => vault.bookmarks.includes(p));
  return [
    { label: tn(paths.length, "{count} item selected", "{count} items selected"), disabled: true },
    { label: "", separator: true },
    ...(files.length
      ? [
          {
            label:
              files.length === 1
                ? t("Open file in new tabs")
                : tn(files.length, "Open {count} file in new tabs", "Open {count} files in new tabs"),
            action: () => void openAll(files),
          },
        ]
      : []),
    {
      label: allBookmarked ? t("Remove bookmarks") : t("Bookmark all"),
      action: () => void vault.toggleBookmarks(paths),
    },
    ...(files.length
      ? [
          {
            label: t("Copy note links"),
            action: () => void copyText(files.map((path) => wikilinkFor(path)).join("\n")),
          },
        ]
      : []),
    ...(files.length ? [{ label: t("New canvas from selection"), action: () => void canvasFromFiles(files) }] : []),
    { label: "", separator: true },
    { label: t("Move to…"), action: () => pickFolderAndMove(paths) },
    {
      label: tn(paths.length, "Move {count} items to Trash", "Move {count} items to Trash"),
      shortcut: "⌘⌫",
      danger: true,
      action: () => void deletePaths(paths),
    },
  ];
}

async function openAll(paths: string[]) {
  for (const p of paths) await useWorkspace.getState().open(p, { newTab: true });
}

function TreeRow({
  entry,
  depth,
  open,
  order,
  dropping,
  dropProps,
}: {
  entry: Entry;
  depth: number;
  open: boolean;
  order: string[];
  dropping: boolean;
  dropProps: Record<string, (ev: DragEvent) => void>;
}) {
  const renaming = useVault((s) => s.renaming === entry.path);
  const hidden = isHiddenPath(entry.path);
  const selected = useVault((s) => s.selected.has(entry.path));
  const bookmarked = useVault((s) => s.bookmarks.includes(entry.path));
  const folderColor = useVaultPreferences((s) => (entry.is_dir ? s.value.folder_colors[entry.path] : undefined));
  const active = useWorkspace((s) => s.panes.find((p) => p.id === s.focused)?.active === entry.path);

  const onClick = (ev: MouseEvent) => {
    const vault = useVault.getState();
    if (ev.metaKey) return vault.select(entry.path, "toggle");
    if (ev.shiftKey) return vault.select(entry.path, "range", order);
    vault.select(entry.path, "single");
    if (entry.is_dir) vault.toggle(entry.path);
    else void useWorkspace.getState().open(entry.path, { newTab: ev.altKey });
  };

  const onMenu = (ev: MouseEvent) => {
    ev.preventDefault();
    ev.stopPropagation();
    const vault = useVault.getState();
    const several = changeable(order.filter((p) => vault.selected.has(p)));
    const inSelection = !hidden && vault.selected.has(entry.path) && several.length > 1;
    if (!inSelection) vault.select(entry.path, "single");
    const x = ev.clientX,
      y = ev.clientY;
    if (inSelection) return useUi.getState().showMenu(x, y, multiMenu(several));
    void showMenuWhenReady(x, y, () => singleMenu(entry));
  };

  return (
    // biome-ignore lint/a11y/useFocusableInteractive: a11y baseline
    // biome-ignore lint/a11y/useKeyWithClickEvents: a11y baseline
    <div
      // Its tooltip (the path) and name are the person's; the row's other text is checked.
      data-user-label
      className={`tree-row ${active ? "active" : ""} ${selected ? "selected" : ""} ${dropping ? "drop" : ""} ${hidden ? "hidden-entry" : ""}`}
      role="treeitem"
      aria-selected={selected}
      aria-level={depth + 1}
      aria-expanded={entry.is_dir ? open : undefined}
      data-path={entry.path}
      data-folder-color={folderColor}
      aria-label={folderColor ? t("{name}, {folderColor} folder", { name: entry.name, folderColor }) : undefined}
      style={{ paddingLeft: 8 + depth * 14 }}
      draggable={!renaming && !hidden}
      onDragStart={(ev) => {
        const vault = useVault.getState();
        if (!vault.selected.has(entry.path)) vault.select(entry.path, "single");
        dragging = changeable(order.filter((p) => useVault.getState().selected.has(p)));
        const data = {
          [DRAG_TYPE]: JSON.stringify(dragging),
          // Dropped into a note, the drag inserts links to the files.
          "text/plain": dragging.map((p) => (p.includes(".") ? wikilinkFor(p) : p)).join("\n"),
        };
        for (const [type, value] of Object.entries(data)) ev.dataTransfer.setData(type, value);
        ev.dataTransfer.effectAllowed = "copyMove";
        // Out of the window, the drag carries the files too: Finder copies them (dragOut.ts).
        startTreeDrag(dragging, data, ev.currentTarget);
      }}
      onClick={onClick}
      onAuxClick={(ev) =>
        ev.button === 1 && !entry.is_dir && void useWorkspace.getState().open(entry.path, { newTab: true })
      }
      onContextMenu={onMenu}
      title={entry.path}
      {...dropProps}
    >
      <span className="tree-icon">
        {entry.is_dir ? <ChevronRight size={14} className={open ? "chev open" : "chev"} /> : kindIcon(entry.kind)}
      </span>
      {renaming ? (
        <RenameInput entry={entry} />
      ) : (
        <span className="tree-name" data-user-content>
          {entry.is_dir ? entry.name : displayName(entry)}
        </span>
      )}
      {bookmarked && !renaming && <Bookmark size={11} className="tree-mark" aria-label={t("Bookmarked")} />}
    </div>
  );
}
function RenameInput({ entry }: { entry: Entry }) {
  const ref = useRef<HTMLInputElement>(null);
  const shown = displayName(entry);
  const ext = entry.kind === "markdown" ? entry.name.slice(shown.length) : "";
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.focus();
    const dot = entry.is_dir || ext ? -1 : shown.lastIndexOf(".");
    el.setSelectionRange(0, dot > 0 ? dot : shown.length);
  }, [entry.is_dir, ext, shown]);

  const commit = async () => {
    const name = ref.current?.value.trim() ?? "";
    useVault.getState().setRenaming(null);
    if (!name || name === shown) return;
    if (name.includes("/")) {
      useVault.getState().setError(t("Names can't contain “/”. Drag the item to move it."));
      return;
    }
    const dir = parentOf(entry.path);
    await renamePath(entry.path, (dir ? `${dir}/` : "") + name + ext);
  };

  return (
    <input
      aria-label={t("New name")}
      ref={ref}
      className="mds-input tree-rename"
      defaultValue={shown}
      onClick={(e) => e.stopPropagation()}
      onBlur={() => void commit()}
      onKeyDown={(e) => {
        if (e.key === "Enter") ref.current?.blur();
        if (e.key === "Escape") useVault.getState().setRenaming(null);
      }}
    />
  );
}
