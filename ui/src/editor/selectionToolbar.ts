import { EditorSelection, type Extension } from "@codemirror/state";
import { type EditorView, keymap, repositionTooltips, showTooltip, type Tooltip } from "@codemirror/view";
import { useAttention } from "../state/attention";
import { runWorkflowItem, workflowsFor } from "../state/runOn";
import { showMenuWhenReady, useUi } from "../state/ui";
import { useVault } from "../state/vault";
import { baseName, parentOf, uniquePath } from "../paths";
import { vaultPrefs } from "../state/vaultPreferences";
import { linkTextFor, markdownLinkFor, wikiSafe } from "../links";
import { api } from "../ipc/api";
import { errorMessage } from "../ipc/types";
import { editorContext } from "./context";
import { addAiNote } from "./aiNotes";
import { APP_THEME_TOKENS } from "../design-system/appTheme";
import { useSettings } from "../state/settings";
import "../design-system/tokens.css";
import "../design-system/controls.css";
import "./noteControls.css";
import { TASK_BOX } from "../taskMarks";
import { t, tc } from "../i18n";

/** Quote marks, then a heading's `#`s or a list marker with a task's box (any mark). */
const LINE_MARKERS = new RegExp(String.raw`^[ \t>]*(?:#{1,6}[ \t]+|(?:[-*+]|\d+[.)])[ \t]+(?:${TASK_BOX}[ \t]+)?)?`);

type Mark = "**" | "*";

export interface MarkEdit {
  changes: { from: number; to?: number; insert?: string }[];
  selection: { anchor: number; head: number };
}

function starRun(text: string, from: number, direction: -1 | 1) {
  let count = 0;
  for (let index = from; index >= 0 && index < text.length && text[index] === "*"; index += direction) count++;
  return count;
}

function containsMark(run: number, mark: Mark) {
  return mark === "*" ? run % 2 === 1 : run >= 2;
}

export function markdownMarkEdit(doc: string, from: number, to: number, mark: Mark): MarkEdit {
  const text = doc.slice(from, to);
  const outside = containsMark(starRun(doc, from - 1, -1), mark) && containsMark(starRun(doc, to, 1), mark);
  const inside =
    text.length >= mark.length * 2 &&
    containsMark(starRun(text, 0, 1), mark) &&
    containsMark(starRun(text, text.length - 1, -1), mark);
  if (outside) {
    return {
      changes: [
        { from: to, to: to + mark.length },
        { from: from - mark.length, to: from },
      ],
      selection: { anchor: from - mark.length, head: to - mark.length },
    };
  }
  if (inside) {
    return {
      changes: [
        { from: to - mark.length, to },
        { from, to: from + mark.length },
      ],
      selection: { anchor: from, head: to - mark.length * 2 },
    };
  }
  return {
    changes: [
      { from: to, insert: mark },
      { from, insert: mark },
    ],
    selection: { anchor: from + mark.length, head: to + mark.length },
  };
}

function selected(view: EditorView) {
  const range = view.state.selection.main;
  return range.empty ? null : { from: range.from, to: range.to, text: view.state.sliceDoc(range.from, range.to) };
}

/** Toggle a Markdown marker around the current selection as one undoable edit. */
export function toggleSelectionMark(view: EditorView, mark: Mark): boolean {
  const range = selected(view);
  if (!range) return false;
  const edit = markdownMarkEdit(view.state.doc.toString(), range.from, range.to, mark);
  view.dispatch({
    changes: edit.changes,
    selection: EditorSelection.range(edit.selection.anchor, edit.selection.head),
    userEvent: "input.format",
  });
  view.focus();
  return true;
}

function replaceCaptured(view: EditorView, capture: NonNullable<ReturnType<typeof selected>>, replacement: string) {
  if (!view.dom.isConnected) return false;
  if (view.state.sliceDoc(capture.from, capture.to) !== capture.text) return false;
  view.dispatch({
    changes: { from: capture.from, to: capture.to, insert: replacement },
    selection: { anchor: capture.from + replacement.length },
    userEvent: "input.format",
  });
  view.focus();
  return true;
}

export function addWebLink(view: EditorView): boolean {
  const capture = selected(view);
  if (!capture) return false;
  const root = useVault.getState().vault?.root;
  void useUi
    .getState()
    // i18n-ignore: an example address, the same in every language
    .askText({ title: t("Link selected text"), value: "https://", placeholder: "https://example.com" })
    .then((url) => {
      if (!view.dom.isConnected || useVault.getState().vault?.root !== root) return;
      if (url?.trim()) replaceCaptured(view, capture, `[${capture.text}](${url.trim()})`);
      else view.focus();
    });
  return true;
}

export function addNoteLink(view: EditorView): boolean {
  const capture = selected(view);
  if (!capture) return false;
  const vault = useVault.getState();
  const fromPath = view.state.facet(editorContext).path;
  useUi.getState().openPicker({
    placeholder: t("Link selected text to a Mosaic note"),
    items: vault.entries
      .filter((entry) => !entry.is_dir && entry.kind === "markdown" && entry.path !== fromPath)
      .map((entry) => ({ id: entry.path, label: entry.path.replace(/\.md$/i, "") })),
    onPick: (item) => {
      if (!view.dom.isConnected || useVault.getState().vault?.root !== vault.vault?.root) return;
      const target = linkTextFor(item.id, vault.entries, fromPath);
      const natural = target.split("/").pop() ?? target;
      const replacement = !wikiSafe(target)
        ? markdownLinkFor(capture.text, item.id, fromPath)
        : capture.text === natural
          ? `[[${target}]]`
          : `[[${target}|${capture.text}]]`;
      replaceCaptured(view, capture, replacement);
    },
  });
  return true;
}

/**
 * A note name from text: without Markdown markup and the characters a file name or a link can't hold,
 * at most 60 characters, cut at a word where it can be.
 */
export function cleanNoteName(text: string): string {
  const plain = text
    .replace(LINE_MARKERS, "")
    .replace(/!?\[\[([^\]|]*\|)?([^\]]*)\]\]/g, "$2")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/(\*\*|__|~~|==|[*`])/g, "")
    .replace(/[\\/:*?"<>|#^[\]]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^\.+/, "")
    .trim();
  if (plain.length <= 60) return plain;
  const cut = plain.slice(0, 60);
  const space = cut.lastIndexOf(" ");
  return (space > 30 ? cut.slice(0, space) : cut).trim();
}

/** The name offered for a note made from `text`: its first heading, else its first line. */
export function suggestNoteName(text: string): string {
  const lines = text.split("\n").filter((l) => l.trim());
  const heading = lines.find((l) => /^[ \t>]*#{1,6}[ \t]/.test(l));
  return cleanNoteName(heading ?? lines[0] ?? "");
}

/** A link to `path` from `fromPath`, in the vault's link style: the shortest `[[link]]`, or a Markdown link. */
function linkTo(path: string, fromPath: string) {
  const name = baseName(path).replace(/\.md$/i, "");
  if (vaultPrefs().link_style === "markdown") return markdownLinkFor(name, path, fromPath);
  // The new note counts even if the tree hasn't listed it yet.
  const entries = useVault.getState().entries;
  const listed = entries.some((e) => e.path === path)
    ? entries
    : [...entries, { path, name: baseName(path), is_dir: false, kind: "markdown" as const, size: 0, mtime: 0 }];
  const target = linkTextFor(path, listed, fromPath);
  return wikiSafe(target) ? `[[${target}]]` : markdownLinkFor(name, path, fromPath);
}

/**
 * Asks for a name, makes a note of that name next to this one holding the selected text, and replaces
 * the selection with a link to it in one editor change. Nothing in the editor changes if the note can't
 * be made; undo brings the text back and leaves the new note.
 */
export function moveSelectionToNewNote(view: EditorView): boolean {
  const capture = selected(view);
  if (!capture?.text.trim() || view.state.readOnly) return false;
  const fromPath = view.state.facet(editorContext).path;
  const root = useVault.getState().vault?.root;
  const ui = useUi.getState();
  void ui
    .askText({
      title: t("Move to new note"),
      value: suggestNoteName(capture.text),
      placeholder: t("Name of the new note"),
    })
    .then(async (answer) => {
      const current = () => view.dom.isConnected && useVault.getState().vault?.root === root;
      if (!current()) return;
      const name = cleanNoteName(answer ?? "");
      if (!name) return view.focus();
      if (view.state.sliceDoc(capture.from, capture.to) !== capture.text) {
        useUi
          .getState()
          .showMessage({ text: t("The selected text changed: select it again to move it."), tone: "error" });
        return;
      }
      const vault = useVault.getState();
      const taken = new Set(vault.entries.map((e) => e.path.toLowerCase()));
      const path = uniquePath(taken, parentOf(fromPath), name, "md");
      try {
        await api.create(path, capture.text.endsWith("\n") ? capture.text : `${capture.text}\n`);
      } catch (e) {
        if (current())
          useUi.getState().showMessage({
            text: t("Couldn't create “{name}”: {error}", { name, error: errorMessage(e) }),
            tone: "error",
          });
        return;
      }
      if (!current()) return;
      await useVault
        .getState()
        .refresh()
        .catch(() => {});
      if (!current()) return;
      const title = baseName(path).replace(/\.md$/i, "");
      if (replaceCaptured(view, capture, linkTo(path, fromPath)))
        useUi.getState().showMessage({ text: t("Moved to “{title}”", { title }), tone: "info" });
      else
        useUi.getState().showMessage({
          text: t("Created “{title}”, but the selected text changed meanwhile, so it stays here too.", { title }),
          tone: "error",
        });
    });
  return true;
}

/** Opens the workflows for the selected text as a menu under the button. The text is the one selected now. */
function runOnSelection(view: EditorView, trigger: HTMLElement) {
  const capture = selected(view);
  if (!capture) return;
  const { path } = view.state.facet(editorContext);
  const bounds = trigger.getBoundingClientRect();
  const build = async () => {
    const item = await runWorkflowItem({ kind: "selection", path, text: capture.text });
    return item.children ?? [item];
  };
  void showMenuWhenReady(bounds.left, bounds.bottom + 4, build, trigger);
}

function button(label: string | Node, title: string, action: () => void, className = "") {
  const element = document.createElement("button");
  element.type = "button";
  element.className = `mds-button mds-button--quiet ${className}`;
  element.append(label);
  element.title = title;
  element.setAttribute("aria-label", title);
  element.addEventListener("mousedown", (event) => event.preventDefault());
  element.addEventListener("click", action);
  return element;
}

function toolbar(view: EditorView) {
  const dom = document.createElement("div");
  dom.className = "mosaic-ds cm-selection-toolbar";
  dom.style.colorScheme = "inherit";
  for (const [token, value] of Object.entries(APP_THEME_TOKENS)) dom.style.setProperty(token, value);
  const syncTheme = () => {
    const settings = useSettings.getState();
    dom.dataset.theme = settings.theme;
    dom.dataset.density = settings.density;
  };
  syncTheme();
  const stopTheme = useSettings.subscribe(syncTheme);
  dom.setAttribute("role", "toolbar");
  dom.setAttribute("aria-label", t("Format selected text"));
  dom.append(
    button(tc("bold button", "B"), t("Bold (⌘B)"), () => void toggleSelectionMark(view, "**"), "strong"),
    button(tc("italic button", "I"), t("Italic (⌘I)"), () => void toggleSelectionMark(view, "*"), "emphasis"),
    button("↗", t("Add web link (⌘K)"), () => void addWebLink(view)),
    button("[[ ]]", t("Link to a Mosaic note"), () => void addNoteLink(view), "note-link"),
    button(t("Move"), t("Move to new note"), () => void moveSelectionToNewNote(view), "move-note"),
    button(t("AI"), t("Add note for the AI"), () => void addAiNote(view), "ai-note"),
  );
  const run = button(t("Run"), t("Run workflow on selected text"), () => runOnSelection(view, run));
  run.setAttribute("aria-haspopup", "menu");
  const syncRun = () => {
    const offered = workflowsFor("selection").length > 0;
    if (offered === dom.contains(run)) return;
    if (offered) dom.append(run);
    else {
      const focused = document.activeElement === run;
      run.remove();
      if (focused) view.focus();
    }
    repositionTooltips(view);
  };
  if (workflowsFor("selection").length) dom.append(run);
  const stopRun = useAttention.subscribe(syncRun);
  dom.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      view.focus();
      return;
    }
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    const buttons = [...dom.querySelectorAll("button")];
    const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
    const next =
      event.key === "Home"
        ? 0
        : event.key === "End"
          ? buttons.length - 1
          : (index + (event.key === "ArrowRight" ? 1 : -1) + buttons.length) % buttons.length;
    event.preventDefault();
    event.stopPropagation();
    buttons[next]?.focus();
  });
  return {
    dom,
    destroy() {
      stopTheme();
      stopRun();
    },
  };
}

const selectionTooltip = showTooltip.compute(["selection"], (state) => {
  const range = state.selection.main;
  if (state.readOnly || range.empty) return null;
  const tooltip: Tooltip = {
    pos: range.from,
    end: range.to,
    above: true,
    strictSide: false,
    arrow: false,
    create: toolbar,
  };
  return tooltip;
});

export const selectionFormatting: Extension = [
  selectionTooltip,
  keymap.of([
    { key: "Mod-b", run: (view) => !view.state.readOnly && toggleSelectionMark(view, "**") },
    { key: "Mod-i", run: (view) => !view.state.readOnly && toggleSelectionMark(view, "*") },
    { key: "Mod-k", run: (view) => !view.state.readOnly && addWebLink(view) },
  ]),
];
