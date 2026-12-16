import { useCallback, useLayoutEffect, useRef } from "react";
import { useWorkspace } from "../../state/workspace";
import { serializeCanvas, type CanvasDoc, type CanvasFormat } from "./jsonCanvas";
import { hoverModeOf } from "./flowHighlight";
import { liveTitles, withLiveTitles } from "./taskCards";
import { copyOf, type CanvasClip } from "./history";
import { commitDoc, growsToFit, reconcileFlow, showGrown, toFlow, withGrownOf, withHeight } from "./canvasModel";
import type { CanvasState } from "./canvasState";

/**
 * The canvas's document: taking in changes from disk, writing the flow back to the file (`commit`),
 * showing a document (`showDoc`), whole-canvas changes (`editDoc`, `addCopy`), growing cards to fit
 * their text (`onOverflow`), and undo and redo. Undo lives here because each of these records its
 * step in the same update that writes the document and the typing and growth refs.
 */
export function useCanvasDoc(
  s: CanvasState,
  initial: CanvasDoc,
  path: string,
  /** How the file was written; saves keep it (see detectCanvasFormat). */
  format: CanvasFormat | undefined,
) {
  // The file changed on disk (another app, an agent, Reload): take it into the open canvas, keeping
  // the view, the selection and any card being edited, instead of starting the editor over.
  const loaded = useRef(initial);
  useLayoutEffect(() => {
    if (loaded.current === initial) return;
    loaded.current = initial;
    s.docRef.current = initial;
    s.history.clear();
    // Tasks the reloaded canvas shows again are no longer off it.
    const shown = new Set(initial.nodes.map((n) => n.task));
    s.setStrayTasks((stray) => (stray.some((id) => shown.has(id)) ? stray.filter((id) => !shown.has(id)) : stray));
    // Changed on disk: growth from now on is only shown, never written for this alone.
    s.lastTypedRef.current = null;
    const next = reconcileFlow(
      { nodes: s.nodesRef.current, edges: s.edgesRef.current },
      toFlow(initial, path, s.onText),
    );
    next.nodes = showGrown(next.nodes, s.grownRef.current);
    s.nodesRef.current = next.nodes;
    s.edgesRef.current = next.edges;
    s.setNodes(next.nodes);
    s.setEdges(next.edges);
    s.setHoverMode(hoverModeOf(initial));
  }, [
    initial,
    path,
    s.onText,
    s.history,
    s.docRef,
    s.setStrayTasks,
    s.nodesRef,
    s.edgesRef,
    s.grownRef,
    s.lastTypedRef,
    s.setNodes,
    s.setEdges,
    s.setHoverMode,
  ]);

  /**
   * Writes the current flow back to JSON Canvas, keeping unknown fields of existing items. `fold`
   * names a card whose grown height is written even when nothing else changed (its text was just
   * edited, and the growth joins that step).
   */
  const commit = useCallback(
    (opts?: { fold?: string }) => {
      const prev = s.docRef.current;
      let next = commitDoc(prev, s.nodesRef.current, s.edgesRef.current);
      // Grown heights don't count as a change: compare with the stored heights put back.
      const grown = s.grownRef.current;
      let base = next;
      if (grown.size) {
        const stored = new Map(prev.nodes.map((n) => [n.id, n]));
        base = {
          ...next,
          nodes: next.nodes.map((n) => {
            const g = grown.get(n.id);
            const was = stored.get(n.id);
            if (g === undefined || !was) return n;
            // Resized by the person since it grew: that height is theirs.
            if (n.height !== g) {
              grown.delete(n.id);
              return n;
            }
            return { ...n, height: was.height };
          }),
        };
      }
      const changed = serializeCanvas(base, format) !== serializeCanvas(prev, format);
      const fold = opts?.fold !== undefined && grown.has(opts.fold);
      if (!changed && !fold) {
        s.typingRef.current = null;
        return;
      }
      if (!changed) next = base.nodes === next.nodes ? next : withGrownOf(base, next, opts!.fold!);
      // Task cards take their Board task's current title into the file, but only with a change the
      // person made: opening, copying or undoing never writes the file for this alone.
      const titles = changed ? liveTitles(next.nodes) : new Map<string, string>();
      if (titles.size) {
        next = { ...next, nodes: next.nodes.map((n) => (titles.has(n.id) ? { ...n, text: titles.get(n.id) } : n)) };
        s.nodesRef.current = s.nodesRef.current.map((f) =>
          titles.has(f.id) ? { ...f, data: { ...f.data, node: { ...f.data.node, text: titles.get(f.id) } } } : f,
        );
        s.setNodes(s.nodesRef.current);
      }
      // What was written isn't grown any more: it is the stored height now.
      for (const n of next.nodes) if (grown.get(n.id) === n.height) grown.delete(n.id);
      s.history.record(prev, s.typingRef.current);
      if (s.typingRef.current === null || s.typingRef.current !== s.lastTypedRef.current) s.lastTypedRef.current = null;
      s.typingRef.current = null;
      s.docRef.current = next;
      useWorkspace.getState().edit(path, serializeCanvas(next, format));
    },
    [path, format, s.history, s.docRef, s.nodesRef, s.edgesRef, s.grownRef, s.typingRef, s.lastTypedRef, s.setNodes],
  );
  s.commitRef.current = commit;

  /**
   * A card's text needs the card to be `needed` px tall: grow it in the view (never below its size in the file). The
   * file keeps its size until the person's next change, or right away when the text was just typed
   * (then the growth is part of that typing step). Reporting the same need twice changes nothing.
   */
  const onOverflow = useCallback(
    (id: string, needed: number) => {
      if (s.presentingRef.current || s.userSizedRef.current.has(id)) return;
      const count = s.growCountRef.current.get(id) ?? 0;
      if (count >= 8) return;
      const f = s.nodesRef.current.find((n) => n.id === id);
      if (!f || !growsToFit(f.data.node)) return;
      const height = f.height ?? f.measured?.height ?? f.data.node.height;
      // Never smaller than the file says; a card that grew may shrink back (its text was edited, or
      // the font arrived after the first measure).
      const grown = Math.max(f.data.node.height, Math.ceil(needed / 4) * 4);
      if (grown === height || (grown < height && !s.grownRef.current.has(id))) return;
      if (grown === f.data.node.height) {
        s.grownRef.current.delete(id);
        s.nodesRef.current = s.nodesRef.current.map((n) => (n.id === id ? withHeight(n, grown) : n));
        s.setNodes(s.nodesRef.current);
        return;
      }
      s.growCountRef.current.set(id, count + 1);
      s.grownRef.current.set(id, grown);
      s.nodesRef.current = s.nodesRef.current.map((n) => (n.id === id ? withHeight(n, grown) : n));
      s.setNodes(s.nodesRef.current);
      if (s.lastTypedRef.current === id) {
        s.typingRef.current = id;
        s.commitRef.current({ fold: id });
      }
    },
    [
      s.presentingRef,
      s.userSizedRef,
      s.growCountRef,
      s.nodesRef,
      s.grownRef,
      s.setNodes,
      s.lastTypedRef,
      s.typingRef,
      s.commitRef,
    ],
  );

  /** Shows and saves `doc` (an undo or redo step, or pasted cards); `select` picks the cards selected after. */
  const showDoc = (doc: CanvasDoc, select?: ReadonlySet<string>) => {
    s.docRef.current = doc;
    // A new step (undo, redo, a menu action): later growth doesn't join the typing before it.
    s.lastTypedRef.current = null;
    let next = reconcileFlow({ nodes: s.nodesRef.current, edges: s.edgesRef.current }, toFlow(doc, path, s.onText));
    next = { ...next, nodes: showGrown(next.nodes, s.grownRef.current) };
    if (select)
      next = {
        nodes: next.nodes.map((n) => (!!n.selected === select.has(n.id) ? n : { ...n, selected: select.has(n.id) })),
        edges: next.edges.map((e) => (e.selected ? { ...e, selected: false } : e)),
      };
    s.nodesRef.current = next.nodes;
    s.edgesRef.current = next.edges;
    s.setNodes(next.nodes);
    s.setEdges(next.edges);
    s.setHoverMode(hoverModeOf(doc));
    useWorkspace.getState().edit(path, serializeCanvas(doc, format));
  };

  /**
   * One change to the whole canvas (arrange, lock, layer order, text style): saved, shown, and one
   * step for ⌘Z. The selection stays as it is unless `select` says otherwise.
   */
  const editDoc = (change: (doc: CanvasDoc) => CanvasDoc, select?: ReadonlySet<string>) => {
    s.commitRef.current();
    const before = s.docRef.current;
    const changed = change(before);
    if (serializeCanvas(changed, format) === serializeCanvas(before, format)) return;
    // A change the person made, so task cards take their Board task's current title with it (one ⌘Z
    // takes both back). Undo and redo go through showDoc alone and never write titles.
    const next = withLiveTitles(changed);
    s.history.record(before);
    showDoc(next, select);
  };
  s.editDocRef.current = editDoc;

  /** Adds a copy of `clip` (with new ids, moved by `offset`) and selects it. */
  const addCopy = (clip: CanvasClip, offset: { x: number; y: number }) => {
    s.commitRef.current();
    const before = s.docRef.current;
    const copy = copyOf(clip, offset);
    s.history.record(before);
    showDoc(
      withLiveTitles({ ...before, nodes: [...before.nodes, ...copy.nodes], edges: [...before.edges, ...copy.edges] }),
      new Set(copy.nodes.map((n) => n.id)),
    );
  };

  /**
   * After an undo or redo from `before` to `after`: an undo that takes the cards of tasks made here
   * off the canvas says those tasks are still on the Board (undo changes only the canvas), and the
   * notice forgets each task a card shows again.
   */
  const noticeStrayTasks = (before: CanvasDoc, after: CanvasDoc, undone: boolean) => {
    const shown = (doc: CanvasDoc) => new Set(doc.nodes.flatMap((n) => (typeof n.task === "string" ? [n.task] : [])));
    const now = shown(after);
    const was = shown(before);
    const gone = undone ? [...s.madeTasks.current].filter((id) => was.has(id) && !now.has(id)) : [];
    s.setStrayTasks((stray) => {
      const next = [...new Set([...stray, ...gone])].filter((id) => !now.has(id));
      return next.length === stray.length && next.every((id, i) => id === stray[i]) ? stray : next;
    });
  };
  const undoStep = () => {
    s.commitRef.current();
    const before = s.docRef.current;
    const doc = s.history.undo(before);
    if (!doc) return;
    showDoc(doc);
    noticeStrayTasks(before, doc, true);
  };
  const redoStep = () => {
    s.commitRef.current();
    const before = s.docRef.current;
    const doc = s.history.redo(before);
    if (!doc) return;
    showDoc(doc);
    noticeStrayTasks(before, doc, false);
  };
  return { commit, onOverflow, showDoc, editDoc, addCopy, noticeStrayTasks, undoStep, redoStep };
}
