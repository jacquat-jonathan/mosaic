// A note in a window of its own (src-tauri/src/note_windows.rs; File › Open in New Window moves a tab
// here). One file for the window's whole life: a title bar with its name, and the same editor or
// viewer a tab shows, over this page's own buffer. No tabs, no sidebars: opening anything else goes
// to the main window (state/workspace.ts), and the commands follow noteWindowCommands.ts.

import { useEffect, useState } from "react";
import { Button, Notice } from "../design-system/components";
import { api, onIndexProgress, onNoteWindowMoved, onVaultReactivated } from "../ipc/api";
import { kindOf } from "../ipc/kinds";
import { startMenu } from "../menu";
import { setWindowCloser } from "../noteWindow";
import { closeNoteWindow, openNoteWindowSession, rejoinVault } from "../noteWindowSession";
import { useShortcuts } from "../shortcuts";
import { startUnsavedJournal } from "../state/journal";
import "../state/settings";
import { startQuitGuard } from "../state/unsaved";
import { useVault } from "../state/vault";
import { useWorkspace } from "../state/workspace";
import { startBookmarkSync, startVaultSync } from "../sync";
import { FileView } from "../viewers/FileView";
import { DesignSystemScope } from "./DesignSystemScope";
import { displayName } from "./FileTree";
import { HistoryModal } from "./lazyHistoryModal";
import { NewNoteDialog } from "./NewNoteDialog";
import { ConfirmDialog, ContextMenu, ErrorToast, PromptDialog } from "./Overlays";
import { Picker } from "./Picker";
import { StatusMessage } from "./StatusMessage";
import "./noteWindow.css";
import { t, tx } from "../i18n";

export function NoteWindow() {
  /** Null while the note loads; false when there is none to show. */
  const [found, setFound] = useState<boolean | null>(null);
  const pane = useWorkspace((s) => s.panes[0]);
  const path = pane?.tabs[0] ?? null;
  const dirty = useWorkspace((s) => (path ? (s.buffers[path]?.dirty ?? false) : false));
  const kind = useWorkspace((s) => (path ? s.buffers[path]?.kind : undefined));
  const offline = useVault((s) => s.offline);
  // A reconnected vault is a new activation: the viewer is built again, as the main window's is, so
  // that what it shows through the asset protocol (images, PDFs, embeds) is asked for again.
  const activation = useVault((s) => s.vault?.session?.generation ?? s.vault?.root ?? "");
  const name = path ? displayName({ name: path.split("/").pop() ?? path, kind: kind ?? kindOf(path) }) : "";

  useEffect(() => {
    let live = true;
    void openNoteWindowSession().then(
      (shown) => {
        if (!live) return;
        setFound(shown !== null);
        if (shown !== null && import.meta.env.VITE_NATIVE_SMOKE === "1") {
          void import("../nativeSmoke").then(({ runNoteWindowSmoke }) => runNoteWindowSmoke(shown));
        }
      },
      () => live && setFound(false),
    );
    return () => {
      live = false;
    };
  }, []);

  useEffect(() => {
    setWindowCloser((deleted) => void closeNoteWindow(deleted));
    return () => setWindowCloser(null);
  }, []);

  // In a browser this is the tab's name; the app's window is named by the host, which follows renames.
  useEffect(() => {
    if (name) document.title = name;
  }, [name]);

  useShortcuts();

  useEffect(() => {
    let cancelled = false;
    const offs: (() => void)[] = [];
    const keep = (p: Promise<() => void>) => void p.then((off) => (cancelled ? off() : offs.push(off)));
    // The vault's tree, which links and embeds resolve against, follows the index as in the main window.
    keep(
      onIndexProgress((p) => {
        if (p.finished && !p.failed) void useVault.getState().refresh();
      }),
    );
    // A change on disk reloads the note, or shows the Conflict bar over unsaved changes.
    keep(startVaultSync());
    keep(startBookmarkSync());
    keep(startMenu());
    keep(startQuitGuard());
    keep(Promise.resolve(startUnsavedJournal()));
    // Renamed or moved through Mosaic: the buffer and its pending save follow the file.
    keep(onNoteWindowMoved((from, to) => useWorkspace.getState().renamed(from, to)));
    keep(onVaultReactivated(() => void rejoinVault()));
    return () => {
      cancelled = true;
      offs.forEach((off) => off());
    };
  }, []);

  return (
    <>
      <div className="shell note-window">
        <DesignSystemScope
          as="header"
          className="note-window-chrome"
          aria-label={t("Window title")}
          data-tauri-drag-region
        >
          <span className="note-window-title">
            {dirty && <span className="note-window-unsaved" role="img" aria-label={t("Unsaved changes")} />}
            <span className="note-window-name">{name || t("Mosaic")}</span>
          </span>
        </DesignSystemScope>
        <div className="shell-body">
          <main className="main">
            {offline && (
              <DesignSystemScope className="note-window-notices">
                <Notice tone="warning" role="alert">
                  {t(
                    "The vault folder is unavailable (disk ejected or folder moved). Unsaved changes are kept in memory; reconnect from the main window.",
                  )}
                </Notice>
              </DesignSystemScope>
            )}
            {path && pane ? (
              <section className="pane" aria-label={name} data-focus-region tabIndex={-1}>
                <div className="pane-body">
                  <FileView key={`${activation}\n${path}`} path={path} paneId={pane.id} />
                </div>
              </section>
            ) : (
              <DesignSystemScope className="document-state">
                {found === false ? (
                  <>
                    <Notice>
                      {tx(
                        "<strong>There is no note to show in this window.</strong> Open it again from the main window.",
                        {
                          strong: (text) => <strong>{text}</strong>,
                        },
                      )}
                    </Notice>
                    <div className="document-state-actions">
                      <Button variant="secondary" onClick={() => void api.closeNoteWindow(false)}>
                        {t("Close window")}
                      </Button>
                    </div>
                  </>
                ) : (
                  <Notice>{t("Loading file…")}</Notice>
                )}
              </DesignSystemScope>
            )}
          </main>
        </div>
      </div>
      <ContextMenu />
      <ConfirmDialog />
      <PromptDialog />
      <Picker />
      <HistoryModal />
      {/* A link to a note that doesn't exist yet asks for its name here; the new note opens in the
          main window, like every other file. */}
      <NewNoteDialog />
      <div className="toast-stack">
        <StatusMessage />
        <ErrorToast />
      </div>
    </>
  );
}
