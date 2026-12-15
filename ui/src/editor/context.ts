import { Facet } from "@codemirror/state";

/** What editor extensions need from the app, injected per editor instance. */
export interface EditorContext {
  path: string;
  /** Vault path for a link target, or null if unresolved. `markdown` for `[](url)` / `![](url)` links. */
  resolve(target: string, markdown?: boolean): string | null;
  /**
   * Opens a wikilink target (creating the note if unresolved). With `markdown`, `target` is a
   * Markdown link's decoded path: it resolves relative to the note first and is taken whole, so `#`
   * or `^` in a file name doesn't split it. `subpath` is what followed `#` where `target` no longer
   * holds it (a Markdown link's `#page=2`): a PDF opens at that page.
   */
  openLink(target: string, newTab: boolean, markdown?: boolean, subpath?: string | null): void;
  /** Open an already resolved vault file in a new tab. */
  openFile?(path: string): void;
  openExternal(url: string): void;
  openTag(tag: string): void;
  fileUrl(path: string): Promise<string>;
  readText(path: string): Promise<string>;
  /**
   * Copies files dropped from Finder next to the note and resolves to the text embedding them, or
   * returns null when the drop holds no files (then the editor handles it as usual).
   */
  importDrop(dt: DataTransfer): Promise<string> | null;
  /**
   * Saves images pasted from the clipboard next to the note and resolves to the text embedding them,
   * or returns null when the clipboard holds no image (then it's an ordinary paste).
   */
  importPaste?(dt: DataTransfer): Promise<string> | null;
  /**
   * Candidates for [[ completion. `markdown` is a whole Markdown link written instead of `[[…]]`, for
   * names a wikilink can't hold (`#`, `^`, `|`, brackets).
   */
  linkCandidates(): { label: string; detail: string; insert?: string; markdown?: string }[];
  /** Turns a ```mermaid block into an editable canvas next to the note (flowcharts, state diagrams). */
  openAsDiagram?(source: string): void;
}

export const editorContext = Facet.define<EditorContext, EditorContext>({
  combine: (values) => values[0],
});
