// The mock's desktop, CLI and AI setup, window and updater commands.

import type { commands } from "../../bindings";
import { M } from "../state";
import { err, notInMock } from "../files";
import { emit } from "../events";
import { updateStatus, fakeUpdate, cancelFakeUpdate } from "../updater";
import { noteWindowCommands, noteWindowQuitCommands } from "../noteWindows";

const MOCK_DESKTOP_CONFIG = "~/Library/Application Support/Claude/claude_desktop_config.json";
const MOCK_SKILL_DIR = "~/.claude/skills/mosaic";
/** A small fixed spell checker list (NSSpellChecker identifiers), preferred languages first. */
export const MOCK_SPELLCHECK_LANGUAGES = ["en", "fr_CH", "de", "en_GB", "pt_BR"];

export const appCommands = {
  printWindow: async () => notInMock("print_window"),
  // The browser has no native menu bar.
  syncMenu: async () => {},
  setMenuTexts: async () => null,
  // The browser has no app to quit. The one request a page answers is a note window's, asked to
  // save and close before the main page switches vaults (../noteWindows.ts).
  ...noteWindowQuitCommands,
  // No global shortcuts or second window in the browser: `?window=capture` shows the form instead.
  setCaptureShortcut: async () => null,
  showCapture: async () => {},
  hideCapture: async () => {},
  // A note in a window of its own is a popup of this page (../noteWindows.ts).
  ...noteWindowCommands,
  // The host sets macOS's spell checker; the mock only refuses what its fixed list doesn't offer.
  spellcheckLanguages: async () => [...MOCK_SPELLCHECK_LANGUAGES],
  setSpellcheckLanguage: async (choice) => {
    if (choice.kind === "language" && !MOCK_SPELLCHECK_LANGUAGES.includes(choice.code))
      throw err("invalid", `This Mac's spell checker doesn't offer “${choice.code}”.`);
    return null;
  },
  // One window in the browser: the event comes back to this page, which reloads into the language.
  setInterfaceLanguage: async (language) => {
    if (!/^[a-z]{2,16}$/.test(language)) throw err("invalid", `“${language}” is not an interface language`);
    emit("interface-language-changed", { language });
    return null;
  },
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
    desktop: { path: MOCK_DESKTOP_CONFIG, state: M.mockDesktopState, tools: M.mockDesktopTools },
    claude_code: [],
  }),
  writeClaudeDesktopConfig: async (tools) => {
    if (tools.length === 0) throw err("invalid", "choose at least one group of tools");
    M.mockDesktopState = { state: "configured" };
    M.mockDesktopTools = [...tools];
    return { path: MOCK_DESKTOP_CONFIG, state: M.mockDesktopState, tools: M.mockDesktopTools };
  },
  removeClaudeDesktopEntry: async () => {
    if (M.mockDesktopState.state === "configured" || M.mockDesktopState.state === "different") {
      M.mockDesktopState = { state: "not-configured" };
      M.mockDesktopTools = [];
    }
    return { path: MOCK_DESKTOP_CONFIG, state: M.mockDesktopState, tools: M.mockDesktopTools };
  },
  skillStatus: async () => ({ path: MOCK_SKILL_DIR, state: M.mockSkillState }),
  installSkill: async () => {
    M.mockSkillState = "current";
    return { path: MOCK_SKILL_DIR, state: M.mockSkillState };
  },
  removeSkill: async () => {
    M.mockSkillState = "missing";
    return { path: MOCK_SKILL_DIR, state: M.mockSkillState };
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
