// This module is reachable only in an explicit VITE_NATIVE_SMOKE production test build.
import { invoke } from "@tauri-apps/api/core";
import { moveToNewWindow } from "./actions";
import { api, fileUrl, inTauri, onVaultChanged } from "./ipc/api";
import { useNoteWindows } from "./noteWindow";
import { closeNoteWindow } from "./noteWindowSession";
import { useVault } from "./state/vault";
import { useWorkspace } from "./state/workspace";
import { collectViewerDiagnostics } from "./nativeSmokeDiagnostics";
import { launchMark } from "./perfMarks";

/** What the runner (scripts/native-smoke/run.py) asked of this launch. */
interface SmokeContext {
  vault: string;
  phase: string;
  /** Echoed in every report: the runner only accepts the report of the launch it started. */
  launch: string;
  /** `measure` only: how many generated notes the index must hold before the launch counts. */
  notes: number;
  indexWaitMs: number;
}

/** Every generated note carries this tag (scripts/native-smoke/measure.py), so the index's own
 *  count of it says how many of them are indexed. */
const GENERATED_TAG = "mosaicperf";

/** The note the journey moves to a window of its own, and what that window writes in it. */
const WINDOW_NOTE = "Own window.md";
const WINDOW_EDIT = "# Edited in its own window\n";

function assert(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The launch marks (./perfMarks.ts) in ms since `timeOrigin`, the epoch time the page started loading. */
const timings = () => ({
  timeOrigin: performance.timeOrigin,
  uiStart: launchMark("mosaic:ui-start"),
  bootDone: launchMark("mosaic:boot-done"),
  treeReady: launchMark("mosaic:tree-ready"),
});

/**
 * A launch that is only measured: the app's own boot restored the vault, so this waits for the file
 * tree and for the index to hold every generated note, then lets the window settle. The runner
 * samples memory once this reports. A partial index is a failure, never a sample.
 */
async function measureLaunch(context: SmokeContext, mark: (label: string) => Promise<void>) {
  // The smoke run starts once the app's boot settled, so the vault is normally there already.
  const restored = () => useVault.getState().vault?.root === context.vault;
  const vaultDeadline = Date.now() + 10_000;
  while (!restored() && Date.now() < vaultDeadline) await sleep(50);
  assert(restored(), "the launch did not restore the vault");
  const treeDeadline = Date.now() + 60_000;
  while (launchMark("mosaic:tree-ready") === null && Date.now() < treeDeadline) await sleep(50);
  assert(launchMark("mosaic:tree-ready") !== null, "the file tree never had rows");
  await mark("file tree ready");
  let indexedNotes = 0;
  if (context.notes > 0) {
    const indexDeadline = Date.now() + context.indexWaitMs;
    for (;;) {
      indexedNotes = (await api.tags()).find((tag) => tag.tag === GENERATED_TAG)?.count ?? 0;
      if (indexedNotes === context.notes || Date.now() >= indexDeadline) break;
      await sleep(250);
    }
    assert(indexedNotes === context.notes, `index incomplete: ${indexedNotes} of ${context.notes} generated notes`);
  }
  await mark("index holds every generated note");
  await sleep(2000);
  return { indexedNotes, entries: useVault.getState().entries.length };
}

/**
 * The note window's half of the journey, run by that window once it shows its file: an edit, then
 * the window's own close, which saves first. The main window's half checks the file.
 */
export async function runNoteWindowSmoke(path: string) {
  if (path !== WINDOW_NOTE) return;
  useWorkspace.getState().edit(path, WINDOW_EDIT);
  await closeNoteWindow();
}

export async function runNativeSmoke() {
  const checks: string[] = [];
  let launch: string | undefined;
  const runtimeErrors: string[] = [];
  const captureError = (event: ErrorEvent) => runtimeErrors.push(event.message);
  const captureRejection = (event: PromiseRejectionEvent) => runtimeErrors.push(String(event.reason));
  window.addEventListener("error", captureError);
  window.addEventListener("unhandledrejection", captureRejection);
  const mark = async (label: string) => {
    checks.push(label);
    await invoke("smoke_report", { report: { pending: true, launch, checks } });
  };
  let unlisten: (() => void) | undefined;
  try {
    assert(inTauri, "smoke must run in a real Tauri webview");
    const context = await invoke<SmokeContext>("smoke_context");
    launch = context.launch;
    await mark("frontend started");
    if (context.phase === "measure") {
      const measured = await measureLaunch(context, mark);
      await invoke("smoke_report", {
        report: { ok: true, launch, checks, phase: context.phase, timings: timings(), ...measured },
      });
      return;
    }
    // App boot already restores the last vault on restart. Reopening it would race a second
    // index/watcher lifecycle and would not test the actual restoration path.
    if (useVault.getState().vault?.root !== context.vault) {
      await useVault.getState().openVault(context.vault);
    }
    assert(useVault.getState().vault?.root === context.vault, "native vault activation failed");
    await mark("real IPC open vault");
    if (context.phase === "restart") {
      assert((await api.read("Smoke.md")).content === "# External MCP edit\n", "restart lost external content");
      assert(
        (await api.plannerTasks()).some((task) => task.title === "Native smoke task"),
        "restart lost planner task",
      );
      await mark("restart preserved notes and planner");
    } else {
      await api.create("Smoke.md", "# Initial\n");
      await useWorkspace.getState().open("Smoke.md");
      useWorkspace.getState().edit("Smoke.md", "# Native editor save\n");
      await useWorkspace.getState().save("Smoke.md");
      const before = await api.read("Smoke.md");
      assert(before.content === "# Native editor save\n", "editor save failed");
      await mark("editor store save through native IPC");
      let changed = false;
      unlisten = await onVaultChanged((event) => {
        if (event.paths.includes("External-marker.md")) changed = true;
      });
      await invoke("smoke_external");
      const deadline = Date.now() + 15000;
      while (!changed && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 100));
      assert(changed, "external MCP edit did not emit native watcher event");
      assert((await api.read("Smoke.md")).content === "# External MCP edit\n", "MCP write not visible through IPC");
      let conflict = false;
      try {
        await api.write("Smoke.md", "stale overwrite", before.hash);
      } catch (error) {
        conflict = (error as { code?: string }).code === "conflict";
      }
      assert(conflict, "stale write was not rejected with conflict code");
      await mark("bundled MCP handshake, watcher, and stale-write conflict");
      await api.createPlannerTask({ title: "Native smoke task", description: "Fixture only", status: "new" });
      await mark("native planner mutation");
      // The tab moves to a second webview, which edits the note and closes itself
      // (runNoteWindowSmoke): closing must save the edit, as closing a tab does.
      await api.create(WINDOW_NOTE, "# Still a tab\n");
      await useWorkspace.getState().open(WINDOW_NOTE);
      await moveToNewWindow(WINDOW_NOTE);
      assert(useNoteWindows.getState().paths.includes(WINDOW_NOTE), "the note did not get a window of its own");
      assert(
        useWorkspace.getState().panes.every((pane) => !pane.tabs.includes(WINDOW_NOTE)),
        "the moved note kept its tab",
      );
      await mark("note moved from its tab to a window of its own");
      const windowDeadline = Date.now() + 30_000;
      let inWindow = "";
      while (Date.now() < windowDeadline) {
        inWindow = (await api.read(WINDOW_NOTE)).content ?? "";
        if (inWindow === WINDOW_EDIT && !useNoteWindows.getState().paths.length) break;
        await sleep(100);
      }
      assert(inWindow === WINDOW_EDIT, `the note window closed without saving, or never edited: ${inWindow}`);
      assert(!useNoteWindows.getState().paths.length, "the note window saved its edit but did not close");
      await mark("note window saved its edit when it closed");
    }
    await mark("opening packaged image viewer");
    await useWorkspace.getState().open("pixel.png");
    const imageDeadline = Date.now() + 15000;
    let image: HTMLImageElement | null = null;
    while (Date.now() < imageDeadline) {
      image = document.querySelector<HTMLImageElement>('.image-viewer img[alt="pixel.png"]');
      if (image?.complete && image.naturalWidth === 1) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert(image?.complete && image.naturalWidth === 1, "packaged image viewer did not decode the native asset");
    await mark("packaged image decoded; fetching PDF range");
    const pdf = await fetch(await fileUrl("fixture.pdf"), { headers: { Range: "bytes=0-7" } });
    const pdfPrefix = await pdf.text();
    assert(
      pdf.status === 206 && pdfPrefix.length === 8 && pdfPrefix.startsWith("%PDF-"),
      "PDF asset did not honor the requested byte range",
    );
    await mark("PDF byte range verified; opening packaged PDF viewer");
    await useWorkspace.getState().open("fixture.pdf");
    const pdfDeadline = Date.now() + 15000;
    while (
      !document.querySelector(".pdf-viewer .pdf-page:not([aria-busy=true]) canvas:not([hidden])") &&
      Date.now() < pdfDeadline
    ) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const canvas = document.querySelector<HTMLCanvasElement>(
      ".pdf-viewer .pdf-page:not([aria-busy=true]) canvas:not([hidden])",
    );
    assert(canvas && canvas.width > 0, "packaged PDF viewer failed to render");
    await mark("WKWebView image decode, PDF asset fetch and packaged PDF viewer");
    const wav = await fetch(await fileUrl("chime.wav"), { headers: { Range: "bytes=0-1" } });
    const wavPrefix = await wav.text();
    assert(
      wav.status === 206 &&
        wavPrefix === "RI" &&
        wav.headers.get("Content-Type") === "audio/wav" &&
        wav.headers.get("Content-Range") === "bytes 0-1/4044",
      "media asset did not answer WebKit's two-byte range probe",
    );
    await mark("media range probe verified; opening packaged media viewer");
    await useWorkspace.getState().open("chime.wav");
    const audioDeadline = Date.now() + 15000;
    let audio: HTMLAudioElement | null = null;
    while (Date.now() < audioDeadline) {
      audio = document.querySelector<HTMLAudioElement>(".media-viewer audio");
      if (audio && audio.readyState >= HTMLMediaElement.HAVE_METADATA) break;
      await sleep(100);
    }
    assert(
      audio && audio.readyState >= HTMLMediaElement.HAVE_METADATA && Math.abs(audio.duration - 0.5) < 0.01,
      `packaged media viewer did not load the clip's details (duration ${audio?.duration}, error ${audio?.error?.code})`,
    );
    await mark("WKWebView media playback metadata through the asset protocol");
    await useWorkspace.getState().open("Smoke.md");
    await useWorkspace.getState().reload("Smoke.md");
    await invoke("smoke_report", {
      report: { ok: true, launch, checks, phase: context.phase, timings: timings(), userAgent: navigator.userAgent },
    });
  } catch (error) {
    await invoke("smoke_report", {
      report: {
        ok: false,
        launch,
        checks,
        error: String(error),
        timings: timings(),
        detail: {
          viewer: collectViewerDiagnostics(),
          activePath: useWorkspace.getState().activePath(),
          runtimeErrors: runtimeErrors.slice(-10),
          userAgent: navigator.userAgent,
        },
      },
    });
  } finally {
    unlisten?.();
    window.removeEventListener("error", captureError);
    window.removeEventListener("unhandledrejection", captureRejection);
  }
}
