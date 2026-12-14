import { useEffect, useMemo, useRef, useState } from "react";
import { dropNoteView, setNoteView } from "../editor/noteViews";
import { EditorView } from "@codemirror/view";
import { NoteToolbar } from "../editor/NoteToolbar";
import { toolbarState, type ToolbarState } from "../editor/formatCommands";
import { CodeMirror } from "../editor/CodeMirror";
import { markdownExtensions } from "../editor/setup";
import { refreshPreview, FRONTMATTER_RE } from "../editor/livePreview";
import type { EditorContext } from "../editor/context";
import { useWorkspace, type Buffer } from "../state/workspace";
import { useVault } from "../state/vault";
import { api, fileUrl, openExternal } from "../ipc/api";
import { errorMessage } from "../ipc/types";
import { joinRelative, linkTextFor, markdownLinkFor, resolveLink, wikiSafe } from "../links";
import { offerIfAmbiguous } from "../linkChoices";
import { droppedItems, embedsFor, importDropped, isFinderDrag, newFileOfKind, newNote } from "../actions";
import { parentOf, baseName } from "../state/vault";
import { useUi } from "../state/ui";
import { prefs } from "../state/settings";
import { vaultPrefs } from "../state/vaultPreferences";
import { Notice } from "../design-system/components";
import { DesignSystemScope } from "../views/DesignSystemScope";
import "./sourceControls.css";
import "../editor/editorControls.css";

/** "Pasted image 2026-10-02 143005.png" (a second image in one paste gets " 2"). */
export function pastedName(file: { type: string }, index: number, now = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const sub = file.type.split("/")[1]?.split("+")[0] ?? "png";
  const ext = sub === "jpeg" ? "jpg" : sub === "svg" ? "svg" : /^[a-z0-9]+$/.test(sub) ? sub : "png";
  return `Pasted image ${stamp}${index ? ` ${index + 1}` : ""}.${ext}`;
}

/** Files above this size open read-only so the UI stays responsive. */
export const LARGE_FILE_BYTES = 5 * 1024 * 1024;

export function editorContextFor(path: string): EditorContext {
  const entries = () => useVault.getState().entries;
  const resolve = (target: string, markdown = false) =>
    resolveLink(target, entries(), path, useVault.getState().aliases, markdown);
  return {
    path,
    resolve,
    async openLink(target, newTab, markdown = false) {
      newTab ||= prefs().openLinksNewTab;
      // A Markdown link names a path relative to this note, and `#` or `^` can be part of a file name.
      const written = markdown ? target : target.split("#")[0].split("^")[0];
      const resolved = resolve(written, markdown);
      if (resolved) {
        await useWorkspace.getState().open(resolved, { newTab });
        // Other notes with the same name: the nearest opened; offer the rest.
        offerIfAmbiguous(written, markdown, path, resolved, newTab);
        return;
      }
      const name = markdown
        ? (joinRelative(parentOf(path), target.trim()) ?? "").replace(/\.md$/i, "")
        : target.split(/[#^|]/)[0].trim();
      if (!name) return;
      if (!/\.[a-z0-9]+$/i.test(name) || name.toLowerCase().endsWith(".md")) {
        await newNote(parentOf(name), baseName(name), newTab);
        return;
      }
      const created = await newFileOfKind("", name, /\.[a-z0-9]+$/i.test(name) ? "" : "md", "");
      if (!created) useVault.getState().setError(`Couldn't create “${name}”.`);
    },
    openFile: (file) => {
      void useWorkspace
        .getState()
        .open(file, { newTab: true })
        .catch((cause) => useVault.getState().setError(`Couldn't open image: ${errorMessage(cause)}`));
    },
    openExternal: (url) => void openExternal(url),
    openTag: (tag) => useUi.getState().showSearch(`tag:${tag}`),
    fileUrl,
    readText: async (p) => (await api.read(p)).content ?? "",
    importPaste(dt) {
      const images = [...dt.files].filter((f) => f.type.startsWith("image/"));
      if (!images.length) return null;
      const dir = vaultPrefs().attachment_location === "folder" ? vaultPrefs().attachment_folder : parentOf(path);
      return Promise.all(
        images.map(
          async (f, i) =>
            (
              await api.importFile(
                dir ? `${dir}/${pastedName(f, i)}` : pastedName(f, i),
                new Uint8Array(await f.arrayBuffer()),
              )
            ).path,
        ),
      ).then(
        (paths) => embedsFor(paths, path),
        (e) => {
          useVault.getState().setError(`Couldn't save the pasted image: ${errorMessage(e)}`);
          return "";
        },
      );
    },
    importDrop(dt) {
      if (!isFinderDrag(dt)) return null;
      return importDropped(
        droppedItems(dt),
        vaultPrefs().attachment_location === "folder" ? vaultPrefs().attachment_folder : parentOf(path),
      ).then((paths) => {
        const dirs = new Set(
          entries()
            .filter((e) => e.is_dir)
            .map((e) => e.path),
        );
        return embedsFor(
          paths.filter((p) => !dirs.has(p)),
          path,
        );
      });
    },
    async openAsDiagram(source) {
      try {
        const { mermaidToCanvas } = await import("../diagrams/mermaidToCanvas");
        const { serializeCanvas } = await import("./canvas/jsonCanvas");
        const doc = await mermaidToCanvas(source);
        const stem = `${path.split("/").pop()!.replace(/\.md$/i, "")} diagram`;
        await newFileOfKind(parentOf(path), stem, "canvas", serializeCanvas(doc));
      } catch (e) {
        useVault.getState().setError(`Couldn't open the diagram: ${errorMessage(e)}`);
      }
    },
    linkCandidates: () => {
      const all = entries();
      const files = all
        .filter((e) => !e.is_dir && e.path !== path)
        .map((e) => {
          const label = linkTextFor(e.path, all, path);
          const detail = e.path.includes("/") ? e.path : "";
          // `[[C# tips]]` would mean note "C", heading "tips": such names get a Markdown link.
          if (wikiSafe(label)) return { label, detail };
          return { label, detail, markdown: markdownLinkFor(baseName(e.path).replace(/\.md$/i, ""), e.path, path) };
        });
      const aliases = useVault.getState().aliases.map(([alias, p]) => {
        const text = linkTextFor(p, all, path);
        return wikiSafe(text) && !/[[\]]/.test(alias)
          ? { label: alias, detail: `alias of ${p}`, insert: `${text}|${alias}` }
          : { label: alias, detail: `alias of ${p}`, markdown: markdownLinkFor(alias, p, path) };
      });
      return [...files, ...aliases];
    },
  };
}

export function MarkdownEditor({ buffer }: { buffer: Buffer }) {
  const path = buffer.path;
  const readOnly = (buffer.content?.length ?? 0) > LARGE_FILE_BYTES;
  const view = useRef<EditorView | null>(null);
  const [toolbarView, setToolbarView] = useState<EditorView | null>(null);
  const [toolbar, setToolbar] = useState<ToolbarState>({ block: 0, list: null });
  const extensions = useMemo(
    () => [
      markdownExtensions(editorContextFor(path), (text, v) => useWorkspace.getState().edit(path, text, v), readOnly),
      // The toolbar shows the caret line's text style and list kind.
      EditorView.updateListener.of((update) => {
        // With the note in two panes, commands act on the one used last.
        if (update.focusChanged && update.view.hasFocus) setNoteView(path, update.view);
        if (!update.docChanged && !update.selectionSet) return;
        const next = toolbarState(update.state);
        setToolbar((current) => (current.block === next.block && current.list === next.list ? current : next));
      }),
    ],
    [path, readOnly],
  );

  // Re-render link states when files appear, disappear or move.
  const entries = useVault((s) => s.entries);
  useEffect(() => {
    view.current?.dispatch({ effects: refreshPreview.of(null) });
  }, [entries]);

  return (
    <DesignSystemScope className="md-scroll note-editor-controls source-editor-controls">
      {readOnly && (
        <DesignSystemScope className="note-readonly">
          <Notice tone="warning">This file is larger than 5 MB and opened read-only.</Notice>
        </DesignSystemScope>
      )}
      {!readOnly && <NoteToolbar view={toolbarView} state={toolbar} />}
      <CodeMirror
        className="md-editor"
        doc={buffer.content ?? ""}
        version={buffer.version}
        editedBy={buffer.editedBy}
        extensions={extensions}
        onView={(v) => {
          if (!v && view.current) dropNoteView(path, view.current);
          view.current = v;
          setToolbarView(v);
          if (v) setToolbar(toolbarState(v.state));
          if (v) setNoteView(path, v);
          // Start below the properties block so it opens rendered, like Obsidian.
          const fm = v && FRONTMATTER_RE.exec(v.state.doc.toString());
          if (v && fm) v.dispatch({ selection: { anchor: Math.min(fm[0].length + 1, v.state.doc.length) } });
        }}
        autoFocus
      />
    </DesignSystemScope>
  );
}
