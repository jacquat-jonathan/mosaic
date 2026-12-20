import { useEffect, useState } from "react";
import { api, onIndexProgress } from "./ipc/api";
import { markOnce } from "./perfMarks";
import { Welcome } from "./views/Welcome";
import { WindowChrome } from "./views/WindowChrome";
import { FeedbackHost } from "./views/FeedbackDialog";
import { DestinationNavigation } from "./views/DestinationNavigation";
import { SidebarHeader } from "./views/SidebarHeader";
import { DesignSystemScope } from "./views/DesignSystemScope";
import { errorMessage } from "./ipc/types";
import { useVault } from "./state/vault";
import { FileTree, FileTreeToolbar } from "./views/FileTree";
import { Workspace } from "./views/Workspace";
import { ConfirmDialog, ContextMenu, ErrorToast, PromptDialog } from "./views/Overlays";
import { StatusMessage } from "./views/StatusMessage";
import { revealInTree } from "./actions";
import { useShortcuts } from "./shortcuts";
import { startCaptureShortcut } from "./captureShortcut";
import { startSpellcheckLanguage } from "./spellcheckLanguage";
import { startMenu } from "./menu";
import { startQuitGuard } from "./state/unsaved";
import { startUnsavedJournal } from "./state/journal";
import { RIGHT_DEFAULT, SIDEBAR_DEFAULT, useUi, type Destination } from "./state/ui";
import { RightPanel } from "./views/RightPanel";
import { QuickSwitcher } from "./views/QuickSwitcher";
import { startBookmarkSync, startVaultSync } from "./sync";
import { startNoteWindowSync, startOpenNotesSync } from "./openNotes";
import { startAutomaticUpdates, startUpdateListeners } from "./state/updates";
import "./state/settings";
import { Picker } from "./views/Picker";
import { NewNoteDialog } from "./views/NewNoteDialog";
import { TagRenameDialog } from "./views/TagRenameDialog";
import { Resizer } from "./views/Resizer";
import { HistoryModal } from "./views/HistoryModal";
import { ReleaseHistory } from "./views/ReleaseHistory";
import { UpdatePrompt } from "./views/UpdatePrompt";
import { FeatureTour } from "./views/FeatureTour";
import { startTourOnFirstLaunch } from "./state/tour";
import { AreaSidebar } from "./views/AreaSidebar";
import { useWorkspace } from "./state/workspace";
import { contextKind, isSpecialTab } from "./views/specialTabs";
import { startAttention } from "./state/attention";
import { startNotifications } from "./state/notifications";
import { startIndexHealth } from "./state/indexHealth";
import { IndexHealthNotice } from "./views/IndexHealthNotice";
import { WorkspaceNotices } from "./views/WorkspaceNotices";
import { useReview } from "./state/review";
import { msgc, t, type MessageKey } from "./i18n";
import { number } from "./i18n/format";

/** The sidebar's accessible name for each destination. */
const SIDEBAR_LABELS: Record<Destination, MessageKey> = {
  notes: msgc("sidebar name", "notes sidebar"),
  find: msgc("sidebar name", "find sidebar"),
  ai: msgc("sidebar name", "ai sidebar"),
  board: msgc("sidebar name", "board sidebar"),
};

export function App() {
  const vault = useVault((s) => s.vault);
  const [booting, setBooting] = useState(true);
  const [restored, setRestored] = useState(false);

  useEffect(() => {
    let live = true;
    void (async () => {
      try {
        const current = await api.currentVault();
        if (!live) return;
        const last = current?.root ?? (await api.lastVault());
        if (!live) return;
        if (last) {
          setRestored(true);
          await useVault.getState().openVault(last);
        }
      } catch (cause) {
        if (live) useVault.getState().setError(errorMessage(cause));
      } finally {
        if (live) {
          markOnce("mosaic:boot-done");
          setBooting(false);
        }
      }
    })();
    return () => {
      live = false;
    };
  }, []);

  useEffect(() => {
    if (!booting && import.meta.env.VITE_NATIVE_SMOKE !== "1") startTourOnFirstLaunch(restored);
  }, [booting, restored]);

  useEffect(() => {
    if (!booting && import.meta.env.VITE_NATIVE_SMOKE === "1") {
      void import("./nativeSmoke").then(({ runNativeSmoke }) => runNativeSmoke());
    }
  }, [booting]);

  useShortcuts();

  useEffect(() => {
    // Subscriptions resolve asynchronously; if the effect is cleaned up first (React runs effects twice in
    // development), unsubscribe as soon as they arrive instead of leaking a second listener.
    let cancelled = false;
    const offs: (() => void)[] = [];
    const keep = (p: Promise<() => void>) => void p.then((off) => (cancelled ? off() : offs.push(off)));
    keep(
      onIndexProgress((p) => {
        useVault.setState({ indexing: p.finished ? null : { done: p.done, total: p.total } });
        if (p.finished && !p.failed) void useVault.getState().refresh();
      }),
    );
    keep(startIndexHealth());
    keep(startVaultSync());
    keep(startBookmarkSync());
    keep(startOpenNotesSync());
    keep(startNoteWindowSync());
    keep(startMenu());
    keep(startQuitGuard());
    keep(Promise.resolve(startUnsavedJournal()));
    keep(Promise.resolve(startCaptureShortcut()));
    keep(Promise.resolve(startSpellcheckLanguage()));
    keep(
      startUpdateListeners().then((off) => {
        if (cancelled) return off;
        const stop = import.meta.env.VITE_NATIVE_SMOKE === "1" ? () => {} : startAutomaticUpdates();
        return () => {
          stop();
          off();
        };
      }),
    );
    return () => {
      cancelled = true;
      offs.forEach((off) => off());
    };
  }, []);

  if (booting) return <Welcome loading />;
  return (
    <>
      {vault ? <Main key={vault.session?.generation ?? vault.root} /> : <Welcome />}
      <ContextMenu />
      <ConfirmDialog />
      <PromptDialog />
      <QuickSwitcher />
      <Picker />
      <NewNoteDialog />
      <TagRenameDialog />
      <HistoryModal />
      <FeatureTour />
      <UpdatePrompt />
      <ReleaseHistory />
      {vault && (
        <div className="toast-stack">
          <StatusMessage />
          <ErrorToast />
        </div>
      )}
    </>
  );
}

function Main() {
  const vault = useVault((s) => s.vault)!;
  const [version, setVersion] = useState<string>("");
  const tab = useUi((s) => s.destination);
  const right = useUi((s) => s.rightPanel);
  const left = useUi((s) => s.leftSidebar);
  const sidebarWidth = useUi((s) => s.sidebarWidth);
  const rightWidth = useUi((s) => s.rightWidth);
  const indexing = useVault((s) => s.indexing);
  const active = useWorkspace((s) => s.panes.find((p) => p.id === s.focused)?.active ?? null);
  useEffect(() => startAttention(vault.root), [vault]);
  useEffect(() => startNotifications(vault.root), [vault]);
  useEffect(() => {
    let current = true;
    void api.updateStatus().then(
      (status) => {
        if (current) setVersion(status.version);
      },
      () => {},
    );
    return () => {
      current = false;
    };
  }, []);
  const ui = useUi.getState;
  useEffect(() => {
    const context = window.matchMedia("(max-width: 1100px)");
    const area = window.matchMedia("(max-width: 800px)");
    const collapseContext = () => {
      if (context.matches) useUi.setState({ rightPanel: false });
    };
    const collapseArea = () => {
      if (area.matches) useUi.setState({ leftSidebar: false });
    };
    collapseContext();
    collapseArea();
    context.addEventListener("change", collapseContext);
    area.addEventListener("change", collapseArea);
    return () => {
      context.removeEventListener("change", collapseContext);
      area.removeEventListener("change", collapseArea);
    };
  }, []);
  useEffect(() => {
    if (
      active &&
      !isSpecialTab(active) &&
      useVault.getState().entries.some((entry) => entry.path === active && !entry.is_dir)
    )
      revealInTree(active, { showSidebar: false });
    if (window.matchMedia("(max-width: 800px)").matches) useUi.setState({ leftSidebar: false });
  }, [active]);
  // Agents' proposals arrive from another process: check for them while this vault is open.
  useEffect(() => useReview.getState().watch(), [vault]);
  return (
    <div className={`shell ${left ? "" : "no-left"}`}>
      <WindowChrome vaultName={vault.name} version={version} />
      <FeedbackHost version={version} />
      <div className="shell-body">
        <DestinationNavigation />
        {left && (
          <aside
            className="sidebar"
            style={{ width: sidebarWidth }}
            aria-label={t(SIDEBAR_LABELS[tab])}
            data-focus-region
            tabIndex={-1}
          >
            <SidebarHeader key={vault.root} vault={vault} />
            {tab === "notes" && (
              <>
                <FileTreeToolbar />
                <FileTree />
              </>
            )}
            {tab !== "notes" && <AreaSidebar destination={tab} />}
            {indexing && (
              <DesignSystemScope className="sidebar-indexing" role="status">
                {t("Indexing {done} / {total}", { done: number(indexing.done), total: number(indexing.total) })}
              </DesignSystemScope>
            )}
            <Resizer
              side="right"
              label={t("Resize sidebar")}
              width={sidebarWidth}
              onResize={(w) => ui().setSidebarWidth(w)}
              onReset={() => ui().setSidebarWidth(SIDEBAR_DEFAULT)}
            />
          </aside>
        )}
        <main className="main">
          <WorkspaceNotices />
          <IndexHealthNotice />
          <Workspace />
        </main>
        {right && contextKind(active) && (
          <div className="right-wrap" style={{ width: rightWidth }}>
            <Resizer
              side="left"
              label={t("Resize right panel")}
              width={rightWidth}
              onResize={(w) => ui().setRightWidth(w)}
              onReset={() => ui().setRightWidth(RIGHT_DEFAULT)}
            />
            <RightPanel key={active} />
          </div>
        )}
      </div>
    </div>
  );
}
