// The mock's desktop, CLI and AI setup, window and updater commands.

import type { commands } from "../../bindings";
import { M } from "../state";
import { err, notInMock } from "../files";
import { updateStatus, fakeUpdate, cancelFakeUpdate } from "../updater";

const MOCK_DESKTOP_CONFIG = "~/Library/Application Support/Claude/claude_desktop_config.json";

export const appCommands = {
  printWindow: async () => notInMock("print_window"),
  // The browser has no native menu bar.
  syncMenu: async () => {},
  // The browser has no app to quit (api.ts answers quit requests only inside Tauri).
  holdQuit: async () => {},
  finishQuit: async () => {},
  // No global shortcuts or second window in the browser: `?window=capture` shows the form instead.
  setCaptureShortcut: async () => null,
  showCapture: async () => {},
  hideCapture: async () => {},
  cliInfo: async () => {
    const cmd: string = "cli_info";
    return {
      path: "/Applications/Mosaic.app/Contents/MacOS/mosaic",
      link: "~/.local/bin/mosaic",
      installed: cmd === "install_cli",
    };
  },
  installCli: async () => {
    const cmd: string = "install_cli";
    return {
      path: "/Applications/Mosaic.app/Contents/MacOS/mosaic",
      link: "~/.local/bin/mosaic",
      installed: cmd === "install_cli",
    };
  },
  aiSetupStatus: async () => ({
    desktop: { path: MOCK_DESKTOP_CONFIG, state: M.mockDesktopState },
    claude_code: [],
  }),
  writeClaudeDesktopConfig: async () => {
    M.mockDesktopState = { state: "configured" };
    return { path: MOCK_DESKTOP_CONFIG, state: M.mockDesktopState };
  },
  removeClaudeDesktopEntry: async () => {
    if (M.mockDesktopState.state === "configured" || M.mockDesktopState.state === "different")
      M.mockDesktopState = { state: "not-configured" };
    return { path: MOCK_DESKTOP_CONFIG, state: M.mockDesktopState };
  },
  testMcpConnection: async () => ({
    ok: true,
    server_version: "0.0.0-mock",
    tools: 45,
    no_vault: null,
    error: null,
    stderr: "",
  }),
  updateStatus: async () => {
    return updateStatus();
  },
  checkUpdates: async () => {
    await new Promise((r) => setTimeout(r, 600));
    return {
      latest_version: "0.2.0",
      releases: [
        {
          version: "0.2.0",
          date: "2026-10-01",
          notes: [
            "**Movable window:** drag the sidebar header, tab bar or welcome screen. Updates show the current `version` and *release notes*.",
            "A running update can be cancelled; the installed app stays as it was.",
            "**HTML reports can be trusted per vault:** optionally allow scripts by default for every HTML file in a vault while keeping network access blocked, and override that choice for one page until Mosaic quits. Mermaid blocks embedded in HTML now render as diagrams even when page scripts stay blocked.",
            `Long update references wrap too: https://example.com/releases/${"release-notes-".repeat(30)}`,
          ],
        },
      ],
      update_available: true,
    };
  },
  startUpdate: async () => {
    if (M.updateRunning) throw err("invalid", "An update is already running.");
    fakeUpdate();
    return null;
  },
  cancelUpdate: async () => {
    cancelFakeUpdate();
    return null;
  },
  finishUpdate: async () => {
    window.location.reload();
    return null;
  },
  dismissInstallError: async () => null,
} satisfies Partial<typeof commands>;
