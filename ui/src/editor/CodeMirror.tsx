import { useEffect, useRef } from "react";
import { EditorState, Transaction, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { textChanges } from "./textDiff";
import { rememberTableFocus, restoreTableFocus } from "./TableWidget";

/**
 * Applies a new version of the note from outside (an agent, a sync) as the smallest set of changes,
 * so the caret, selection, scroll position and open widgets map through it. The reload isn't an undo
 * step; the user's own edits stay undoable and are mapped past it.
 */
export function applyReload(view: EditorView, doc: string) {
  // The editor holds line breaks as "\n" (CodeMirror splits on "\r\n", "\r" and "\n"). Compare and
  // diff in that form, or each "\r" of a CRLF file would be inserted as a line of its own.
  const next = doc.replace(/\r\n?/g, "\n");
  const current = view.state.doc.toString();
  if (current === next) return;
  const changes = view.state.changes(textChanges(current, next));
  const focus = rememberTableFocus(view);
  view.dispatch({
    changes,
    annotations: [Transaction.addToHistory.of(false), Transaction.remote.of(true)],
  });
  if (focus) restoreTableFocus(view, focus, changes);
}

/**
 * Hosts one CodeMirror view. `doc` is only applied when `version` changes (a reload from disk) or
 * when another editor of the same buffer (`editedBy`, e.g. the same note in a split) changed it, so
 * typing never round-trips through React.
 */
export function CodeMirror({
  doc,
  version,
  editedBy,
  extensions,
  className,
  autoFocus,
  onView,
}: {
  doc: string;
  version: number;
  editedBy?: unknown;
  extensions: Extension;
  className?: string;
  autoFocus?: boolean;
  onView?: (view: EditorView | null) => void;
}) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);

  // biome-ignore lint/correctness/useExhaustiveDependencies: the view is created once per set of extensions; later documents arrive through the next effect
  useEffect(() => {
    const v = new EditorView({ parent: host.current!, state: EditorState.create({ doc, extensions }) });
    view.current = v;
    onView?.(v);
    if (autoFocus) v.focus();
    return () => {
      onView?.(null);
      v.destroy();
    };
  }, [extensions]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: only a new version from outside replaces the document; typing changes `doc` too
  useEffect(() => {
    const v = view.current;
    if (v) applyReload(v, doc);
  }, [version]);

  useEffect(() => {
    const v = view.current;
    // Another editor of this buffer changed it: show the edit here (marked remote, so not reported back).
    if (v && editedBy !== undefined && editedBy !== v) applyReload(v, doc);
  }, [doc, editedBy]);

  return <div ref={host} className={className} />;
}
