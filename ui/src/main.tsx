import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { CaptureWindow } from "./views/CaptureWindow";
import { NoteWindow } from "./views/NoteWindow";
import { windowKind } from "./noteWindow";
import { ErrorBoundary } from "./views/ErrorBoundary";
import { installNavigationGuard } from "./navigationGuard";
import { markOnce } from "./perfMarks";
import { useSettings } from "./state/settings";
import { loadLanguage, startInLanguage } from "./i18n/loader";
import { listenTo, noBackend } from "./ipc/api";
import "./styles.css";
import { t } from "./i18n";

// A file dropped from Finder where nothing handles it would make the webview navigate to it.
for (const type of ["dragover", "drop"]) {
  window.addEventListener(type, (e) => {
    const dt = (e as DragEvent).dataTransfer;
    if (dt?.types.includes("Files")) e.preventDefault();
  });
}

installNavigationGuard();

/**
 * Every window of the app loads this page; the host marks the quick capture window
 * (src-tauri/src/capture.rs) and a note in a window of its own (src-tauri/src/note_windows.rs).
 * In the browser, `?window=capture` and `?window=note&path=…` choose.
 */
const kind = windowKind();
const isCapture = kind === "capture";

/** Shown when the window itself fails to render; the stores keep their state, so Try again picks up where it was. */
function AppCrashed({ error, reset }: { error: Error; reset(): void }) {
  return (
    <div className="app-crashed" role="alert">
      <h1>{t("Something went wrong")}</h1>
      <p>{t("Mosaic couldn't show this window. Your notes are safe on disk.")}</p>
      <pre>{error.message}</pre>
      <div>
        <button type="button" onClick={reset}>
          {t("Try again")}
        </button>
        <button type="button" onClick={() => location.reload()}>
          {t("Reload")}
        </button>
      </div>
    </div>
  );
}

/** A production build opened outside the app (say, dist/index.html in a browser) has no backend to
 *  read your files: it says so rather than showing anything that looks like a vault. */
function NoBackend() {
  return (
    <div className="app-crashed" role="alert">
      <h1>{t("Mosaic can't run here")}</h1>
      <p>
        {t(
          "This is Mosaic's interface without the app around it, so it can't open your notes. Open the Mosaic app instead.",
        )}
      </p>
    </div>
  );
}

markOnce("mosaic:ui-start");
// Every window (main, note, quick capture) starts here, so each shows the stored language from its
// first render. A language that fails to load leaves the window in English, and says so. (Not a
// top-level await: that splits the entry into many chunks, about 21 KB more for every launch.) The
// window starts even if loading throws (startInLanguage).
void startInLanguage(
  () => loadLanguage(useSettings.getState().interfaceLanguage),
  (language) => {
    createRoot(document.getElementById("root")!).render(
      <StrictMode>
        <ErrorBoundary logName="window" fallback={(error, reset) => <AppCrashed error={error} reset={reset} />}>
          {noBackend ? <NoBackend /> : isCapture ? <CaptureWindow /> : kind === "note" ? <NoteWindow /> : <App />}
        </ErrorBoundary>
      </StrictMode>,
    );
    const failed = language.failed;
    if (failed) void import("./i18n/listen").then((m) => m.reportLanguageFailure(failed));
    if (!noBackend)
      void listenTo<{ language: string }>("interface-language-changed", ({ language }) =>
        import("./i18n/listen").then((m) => m.onLanguageChanged(language, isCapture)),
      );
  },
);

// Dev-only handle for driving the mock backend from browser automation.
if (import.meta.env.DEV && !isCapture) {
  void Promise.all([
    import("./ipc/api"),
    import("./ipc/mock"),
    import("./state/workspace"),
    import("./state/vault"),
  ]).then(([apiMod, mock, ws, vault]) => {
    if (apiMod.inTauri) return;
    Object.assign(window, {
      __mosaic: {
        mockInvoke: mock.mockInvoke,
        mockFileText: mock.mockFileText,
        /** What this window asked the mock for and was refused (ipc/mock/surface.ts). */
        refusedRequests: mock.refusedRequests,
        /** The commands this window has asked the mock for, sorted. */
        requestedCommands: () => [...mock.requestedCommands()].sort(),
        forgetRequests: mock.forgetRequests,
        /** Ends a run started with "Run on this", which otherwise stays running. */
        finishMockRun: mock.finishMockRun,
        useWorkspace: ws.useWorkspace,
        useVault: vault.useVault,
        /** Plays an agent changing bookmarks through the CLI/MCP. */
        async agentBookmarks(paths: string[]) {
          await mock.mockInvoke("set_bookmarks", { paths });
          window.dispatchEvent(new Event("mock-settings-changed"));
        },
        external(paths: string[]) {
          window.dispatchEvent(
            new CustomEvent("mock-vault-changed", {
              detail: { paths, root_missing: false, session: vault.useVault.getState().vault?.session },
            }),
          );
        },
      },
    });
  });
}
