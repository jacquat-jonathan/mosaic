import {
  Compartment,
  EditorSelection,
  EditorState,
  Prec,
  Transaction,
  type Extension,
  type SelectionRange,
} from "@codemirror/state";
import {
  EditorView,
  ViewPlugin,
  type ViewUpdate,
  drawSelection,
  dropCursor,
  keymap,
  tooltips,
  highlightSpecialChars,
  rectangularSelection,
} from "@codemirror/view";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import {
  bracketMatching,
  indentOnInput,
  syntaxHighlighting,
  HighlightStyle,
  type LanguageSupport,
} from "@codemirror/language";
import {
  closeBrackets,
  closeBracketsKeymap,
  autocompletion,
  completionKeymap,
  acceptCompletion,
  type Completion,
  type CompletionContext,
  type CompletionResult,
} from "@codemirror/autocomplete";
import { highlightSelectionMatches, search, searchKeymap } from "@codemirror/search";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { languages } from "@codemirror/language-data";
import { tags } from "@lezer/highlight";
import { treeDragActive, treeDragData } from "../dragOut";
import { editorContext, type EditorContext } from "./context";
import { pendingEditorReports } from "../state/pendingEdits";
import { livePreview } from "./livePreview";
import "./blocks"; // registers the diagram renderers used by code blocks
import { prefs, useSettings } from "../state/settings";
import { slashAt, slashCompletion, slashHint, slashIcon } from "./slashMenu";
import { blockHandles } from "./blockHandles";
import { formatKeymap } from "./formatCommands";
import { lineMarkers } from "./lineMarkers";
import { selectionFormatting } from "./selectionToolbar";
import { t } from "../i18n";
import { editorPhrases } from "./phrases";

const highlight = HighlightStyle.define([
  { tag: tags.keyword, class: "tok-keyword" },
  { tag: [tags.string, tags.special(tags.string)], class: "tok-string" },
  { tag: [tags.number, tags.bool, tags.null, tags.atom], class: "tok-number" },
  { tag: tags.comment, class: "tok-comment" },
  { tag: [tags.function(tags.variableName), tags.function(tags.propertyName)], class: "tok-function" },
  { tag: [tags.typeName, tags.className], class: "tok-type" },
  { tag: [tags.propertyName, tags.attributeName], class: "tok-property" },
  { tag: [tags.operator, tags.punctuation], class: "tok-punct" },
  { tag: tags.tagName, class: "tok-tag" },
  { tag: tags.heading, class: "tok-heading" },
  { tag: tags.monospace, class: "tok-mono" },
  { tag: tags.link, class: "tok-link" },
  { tag: tags.url, class: "tok-url" },
  { tag: tags.processingInstruction, class: "tok-meta" },
]);

/**
 * Live-preview decorations can change a line's height or replace a block as the caret moves. When
 * CodeMirror calculates Up/Down from screen coordinates during that change it may land several
 * Markdown lines away. One key press must never cross more than one logical line; wrapped text still
 * uses CodeMirror's normal visual movement whenever it stays on this or the adjacent line.
 */
export function clampVerticalTarget(
  state: EditorState,
  start: SelectionRange,
  moved: SelectionRange,
  forward: boolean,
): SelectionRange {
  const from = state.doc.lineAt(start.head);
  const to = state.doc.lineAt(moved.head);
  if (Math.abs(to.number - from.number) <= 1) return moved;
  const target = state.doc.line(from.number + (forward ? 1 : -1));
  const head = target.from + Math.min(start.head - from.from, target.length);
  return EditorSelection.cursor(head, forward ? -1 : 1, moved.bidiLevel ?? undefined, moved.goalColumn ?? undefined);
}

function moveLine(view: EditorView, forward: boolean, extend: boolean): boolean {
  const selection = EditorSelection.create(
    view.state.selection.ranges.map((original) => {
      if (!extend && !original.empty) return EditorSelection.cursor(forward ? original.to : original.from);
      let range = original;
      if (extend && range.undirectional && range.head >= range.anchor !== forward)
        range = EditorSelection.range(range.head, range.anchor);
      const moved = clampVerticalTarget(view.state, range, view.moveVertically(range, forward), forward);
      return extend
        ? EditorSelection.range(
            range.anchor,
            moved.head,
            moved.goalColumn ?? undefined,
            moved.bidiLevel ?? undefined,
            moved.assoc,
          )
        : moved;
    }),
    view.state.selection.mainIndex,
  );
  if (selection.eq(view.state.selection, true)) return false;
  view.dispatch({ selection, scrollIntoView: true, userEvent: "select" });
  return true;
}

const stableVerticalKeys = [
  { key: "ArrowUp", run: (view: EditorView) => moveLine(view, false, false) },
  { key: "ArrowDown", run: (view: EditorView) => moveLine(view, true, false) },
  { key: "Shift-ArrowUp", run: (view: EditorView) => moveLine(view, false, true) },
  { key: "Shift-ArrowDown", run: (view: EditorView) => moveLine(view, true, true) },
];

/**
 * Reports the document to the store shortly after typing pauses (serialising a large note on every
 * keystroke is what makes big files feel slow). Pending changes are flushed when the editor closes.
 */
function changeReporter(onChange: (text: string, view: EditorView) => void) {
  return ViewPlugin.fromClass(
    class {
      timer: ReturnType<typeof setTimeout> | undefined;
      readonly report = () => this.flush();
      constructor(readonly view: EditorView) {}
      update(u: ViewUpdate) {
        // A reload from outside (applyReload, marked remote) is already the stored text: reporting it
        // back would mark the file edited and save it.
        if (!u.transactions.some((tr) => tr.docChanged && !tr.annotation(Transaction.remote))) return;
        clearTimeout(this.timer);
        this.timer = setTimeout(() => this.flush(), u.state.doc.length > 50_000 ? 150 : 0);
        // Until reported, a change on disk must not take this typing for a clean buffer.
        pendingEditorReports.add(this.report);
      }
      flush() {
        if (this.timer === undefined) return;
        clearTimeout(this.timer);
        this.timer = undefined;
        pendingEditorReports.delete(this.report);
        onChange(this.view.state.doc.toString(), this.view);
      }
      destroy() {
        this.flush();
      }
    },
  );
}

/**
 * A read-only editor (a note too large to edit, a view-only file) refuses every change to its text,
 * not only typing: checkboxes, query sorting, pastes and other widgets dispatch changes themselves.
 * Only a reload from outside (marked remote, see `applyReload`) may replace it.
 */
export const readOnlyGuard = EditorState.changeFilter.of(
  (tr) => !tr.startState.readOnly || !!tr.annotation(Transaction.remote),
);

function base(onChange: (text: string, view: EditorView) => void): Extension {
  return [
    readOnlyGuard,
    history(),
    drawSelection(),
    dropCursor(),
    highlightSpecialChars(),
    rectangularSelection(),
    indentOnInput(),
    bracketMatching(),
    closeBrackets(),
    highlightSelectionMatches(),
    search({ top: true }),
    editorPhrases(),
    tooltips({ position: "absolute" }),
    EditorState.allowMultipleSelections.of(true),
    syntaxHighlighting(highlight),
    keymap.of([
      ...stableVerticalKeys,
      ...closeBracketsKeymap,
      ...defaultKeymap,
      ...searchKeymap,
      ...historyKeymap,
      ...completionKeymap,
      indentWithTab,
    ]),
    changeReporter(onChange),
  ];
}

/** `[[` completion: vault notes and files. */
export function wikiCompletion(ctx: CompletionContext): CompletionResult | null {
  const m = ctx.matchBefore(/!?\[\[[^[\]|#\n]*/);
  if (!m) return null;
  const start = m.from + m.text.indexOf("[[") + 2;
  const after = ctx.state.sliceDoc(ctx.pos, ctx.pos + 2);
  const ectx = ctx.state.facet(editorContext);
  return {
    from: start,
    options: ectx.linkCandidates().map((c) => ({
      label: c.label,
      detail: c.detail,
      apply: c.markdown
        ? // The whole `[[…]]` becomes the Markdown link; a leading `!` keeps it an embed.
          (view: EditorView, _completion: Completion, from: number, to: number) =>
            view.dispatch({
              changes: { from: from - 2, to: to + (after === "]]" ? 2 : 0), insert: c.markdown },
              selection: { anchor: from - 2 + (c.markdown?.length ?? 0) },
              userEvent: "input.complete",
            })
        : after === "]]"
          ? (c.insert ?? c.label)
          : `${c.insert ?? c.label}]]`,
    })),
    validFor: /^[^[\]|#\n]*$/,
  };
}

const spellcheck = new Compartment();
export const spellcheckAttributes = (on: boolean) => ({
  spellcheck: on ? "true" : "false",
  autocorrect: "off",
  autocapitalize: "off",
});
const spellcheckAttrs = (on: boolean) => EditorView.contentAttributes.of(spellcheckAttributes(on));

/** Applies the Spellcheck setting to editors that are already open. */
const spellcheckFollower = ViewPlugin.define((view) => {
  let on = prefs().spellcheck;
  const stop = useSettings.subscribe(() => {
    if (prefs().spellcheck === on) return;
    on = prefs().spellcheck;
    view.dispatch({ effects: spellcheck.reconfigure(spellcheckAttrs(on)) });
  });
  return { destroy: stop };
});

/** Files dropped from Finder are copied into the vault and embedded where they were dropped. */
/** The text a paste or drop resolved to, inserted where it happened (or at the cursor). */
function insertWhenReady(view: EditorView, pending: Promise<string>, at: number) {
  void pending.then((embeds) => {
    if (!embeds) return;
    const pos = Math.min(at, view.state.doc.length);
    // At the start of a line with text on it, keep that text on its own line (a heading stays a heading).
    const line = view.state.doc.lineAt(pos);
    const text = pos === line.from && line.length > 0 ? `${embeds}\n` : embeds;
    view.dispatch({ changes: { from: pos, insert: text }, selection: { anchor: pos + text.length } });
    view.focus();
  });
}

const finderDrop = EditorView.domEventHandlers({
  paste(e, view) {
    const ctx = view.state.facet(editorContext);
    const pending = e.clipboardData && ctx.importPaste?.(e.clipboardData);
    if (!pending) return false;
    e.preventDefault();
    insertWhenReady(view, pending, view.state.selection.main.head);
    return true;
  },
  drop(e, view) {
    if (!e.dataTransfer || view.state.readOnly) return false;
    if (treeDragActive() && !e.dataTransfer.types.includes("text/plain")) {
      // A tree drag back from outside the window, its links hidden by the files it carries
      // (dragOut.ts): inserted as CodeMirror inserts any dropped text.
      const text = treeDragData(e.dataTransfer, "text/plain");
      if (!text) return false;
      e.preventDefault();
      const at = view.posAtCoords({ x: e.clientX, y: e.clientY }) ?? view.state.selection.main.head;
      view.dispatch({
        changes: { from: at, insert: text },
        selection: { anchor: at, head: at + text.length },
        userEvent: "input.drop",
      });
      view.focus();
      return true;
    }
    const pending = view.state.facet(editorContext).importDrop(e.dataTransfer);
    if (!pending) return false;
    e.preventDefault();
    insertWhenReady(view, pending, view.posAtCoords({ x: e.clientX, y: e.clientY }) ?? view.state.selection.main.head);
    return true;
  },
});

export function markdownExtensions(
  ctx: EditorContext,
  onChange: (text: string, view: EditorView) => void,
  readOnly: boolean,
): Extension {
  return [
    base(onChange),
    editorContext.of(ctx),
    EditorView.lineWrapping,
    // The editable area is a textbox; screen readers need its name.
    EditorView.contentAttributes.of({ "aria-label": t("Note text") }),
    markdown({ base: markdownLanguage, codeLanguages: languages }),
    autocompletion({
      override: [wikiCompletion, slashCompletion],
      icons: false,
      tooltipClass: (state) => (slashAt(state, state.selection.main.head) ? "cm-slash-menu" : ""),
      optionClass: (completion) => (completion.type?.startsWith("mosaic-slash:") ? "cm-slash-option" : ""),
      addToOptions: [
        { position: 20, render: (completion) => slashIcon(completion.type) },
        { position: 90, render: (completion) => slashHint(completion) },
      ],
    }),
    Prec.highest(keymap.of([...completionKeymap, { key: "Tab", run: acceptCompletion }])),
    livePreview(),
    blockHandles,
    lineMarkers,
    formatKeymap,
    selectionFormatting,
    finderDrop,
    spellcheck.of(spellcheckAttrs(prefs().spellcheck)),
    spellcheckFollower,
    EditorState.readOnly.of(readOnly),
  ];
}

export function codeExtensions(
  lang: LanguageSupport | null,
  onChange: (text: string, view: EditorView) => void,
  readOnly: boolean,
  wrap = false,
): Extension {
  return [base(onChange), lang ?? [], wrap ? EditorView.lineWrapping : [], EditorState.readOnly.of(readOnly)];
}
