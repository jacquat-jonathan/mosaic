// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { api } from "../ipc/api";
import type { AgentRule, AiSetupStatus } from "../ipc/types";
import { useUi } from "../state/ui";
import { useVault } from "../state/vault";
import { ConnectAiSection } from "./ConnectAi";

let stored: AgentRule[];
const DESKTOP_PATH = "/Users/me/Library/Application Support/Claude/claude_desktop_config.json";
const SKILL_PATH = "/Users/me/.claude/skills/mosaic";
let setupStatus: AiSetupStatus;
beforeEach(() => {
  setupStatus = { desktop: { path: DESKTOP_PATH, state: { state: "not-configured" }, tools: [] }, claude_code: [] };
  vi.spyOn(api, "aiSetupStatus").mockImplementation(async () => setupStatus);
  vi.spyOn(api, "skillStatus").mockResolvedValue({ path: SKILL_PATH, state: "missing" });
  stored = [{ path: "Projects", access: "review" }];
  useVault.setState({
    vault: { root: "/vault", name: "Vault", history_warning: null },
    entries: [
      { path: "Projects", name: "Projects", is_dir: true, kind: null, size: 0, mtime: 0 },
      { path: "Private", name: "Private", is_dir: true, kind: null, size: 0, mtime: 0 },
    ],
  });
  useUi.setState({ picker: null });
  vi.spyOn(api, "cliInfo").mockResolvedValue({
    path: "/Applications/Mosaic.app/mosaic",
    link: "~/.local/bin/mosaic",
    installed: true,
  });
  vi.spyOn(api, "agentRules").mockImplementation(async () => stored);
  vi.spyOn(api, "setAgentRules").mockImplementation(async (next) => {
    stored = next;
    return null;
  });
  vi.spyOn(api, "tesseraStatus").mockResolvedValue({ paused: false, max_chain_depth: 2, agents: [], runs: [] });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

test("failed rule saves keep the saved access and disable concurrent actions", async () => {
  const user = userEvent.setup();
  let fail!: (reason: Error) => void;
  vi.mocked(api.setAgentRules).mockImplementationOnce(
    () =>
      new Promise((_, reject) => {
        fail = reject;
      }),
  );
  render(<ConnectAiSection />);
  const access = await screen.findByLabelText("Access for Projects");
  await user.selectOptions(access, "hidden");
  expect(access).toHaveProperty("disabled", true);
  expect(screen.getByRole("button", { name: "Add a folder…" })).toHaveProperty("disabled", true);
  await act(async () => fail(new Error("Rule save refused")));
  expect(await screen.findByRole("alert")).toHaveProperty("textContent", "Rule save refused");
  expect(access).toHaveProperty("value", "review");
  expect(access).toHaveProperty("disabled", false);
  expect(document.activeElement).toBe(access);
});

test("a successful write followed by a failed refresh keeps the acknowledged rule and requires reload", async () => {
  const user = userEvent.setup();
  render(<ConnectAiSection />);
  const access = await screen.findByLabelText("Access for Projects");
  vi.mocked(api.agentRules).mockRejectedValueOnce(new Error("Refresh unavailable"));
  await user.selectOptions(access, "read-only");
  await screen.findByRole("button", { name: "Retry folder rules" });
  expect(access).toHaveProperty("value", "read-only");
  expect(access).toHaveProperty("disabled", true);
  await user.click(screen.getByRole("button", { name: "Retry folder rules" }));
  await waitFor(() => expect(access).toHaveProperty("disabled", false));
});

test("stale folder-picker callbacks do not change rules in another vault", async () => {
  const user = userEvent.setup();
  render(<ConnectAiSection />);
  await screen.findByLabelText("Access for Projects");
  await user.click(screen.getByRole("button", { name: "Add a folder…" }));
  const picker = useUi.getState().picker!;
  act(() => useVault.setState({ vault: { root: "/other", name: "Other", history_warning: null } }));
  act(() => picker.onPick({ id: "Private", label: "Private" }));
  expect(api.setAgentRules).not.toHaveBeenCalled();
});

test("a folder is matched as the backend matches rules, so it can't get a second rule by case", async () => {
  stored = [
    { path: "Projects", access: "review" },
    { path: "private", access: "hidden" },
  ];
  render(<ConnectAiSection />);
  await screen.findByLabelText("Access for private");
  expect(screen.getByRole("button", { name: "Add a folder…" })).toHaveProperty("disabled", true);
  expect(screen.getByText("No more folders are available to add.")).toBeTruthy();
  expect(screen.queryByText("Missing")).toBeNull();
});

test("a rule whose folder is gone is marked missing and can be pointed at its folder again", async () => {
  const user = userEvent.setup();
  stored = [{ path: "Secret", access: "hidden" }];
  render(<ConnectAiSection />);
  await screen.findByLabelText("Access for Secret");
  expect(screen.getByText("Missing")).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Choose folder…" }));
  const picker = useUi.getState().picker!;
  expect(picker.items.map((item) => item.id)).toEqual(["Projects", "Private"]);
  await act(async () => picker.onPick({ id: "Private", label: "Private" }));
  expect(api.setAgentRules).toHaveBeenCalledWith([{ path: "Private", access: "hidden" }]);
  await screen.findByLabelText("Access for Private");
  expect(screen.queryByText("Missing")).toBeNull();
});

test("chain-depth save failures preserve the saved depth and allow retry", async () => {
  const user = userEvent.setup();
  const write = vi.spyOn(api, "tesseraSetMaxChainDepth").mockRejectedValue(new Error("Depth save refused"));
  render(<ConnectAiSection />);
  const depth = screen.getByLabelText("Maximum workflow chain depth");
  await waitFor(() => expect(depth).toHaveProperty("disabled", false));
  await user.selectOptions(depth, "0");
  expect(await screen.findByRole("alert")).toHaveProperty("textContent", "Depth save refused");
  expect(depth).toHaveProperty("value", "2");
  expect(write).toHaveBeenCalledWith(0);
});

test("the workflow time limit shows the saved value and saves a new one", async () => {
  const user = userEvent.setup();
  let saved = 45;
  vi.spyOn(api, "tesseraStatus").mockImplementation(async () => ({
    paused: false,
    max_chain_depth: 2,
    max_run_minutes: saved,
    agents: [],
    runs: [],
  }));
  const write = vi.spyOn(api, "tesseraSetMaxRunMinutes").mockImplementation(async (minutes) => {
    saved = minutes;
    return null;
  });
  render(<ConnectAiSection />);
  const limit = screen.getByLabelText("Workflow time limit");
  await waitFor(() => expect(limit).toHaveProperty("value", "45"));
  await user.selectOptions(limit, "60");
  expect(write).toHaveBeenCalledWith(60);
  await waitFor(() => expect(limit).toHaveProperty("value", "60"));
});

test("clipboard failures are visible and copied commands retain follow-vault setup", async () => {
  const user = userEvent.setup();
  const clipboard = vi
    .spyOn(navigator.clipboard, "writeText")
    .mockRejectedValueOnce(new Error("Clipboard denied"))
    .mockResolvedValue();
  render(<ConnectAiSection />);
  await screen.findByText("Installed");
  const block = screen.getByRole("region", { name: "Run once in any terminal — all your projects" });
  await user.click(within(block).getByRole("button"));
  expect(await within(block).findByRole("alert")).toHaveProperty("textContent", "Clipboard denied");
  await user.click(within(block).getByRole("button"));
  await within(block).findByText("Copied to clipboard.");
  expect(clipboard).toHaveBeenLastCalledWith(
    "claude mcp remove --scope user mosaic >/dev/null 2>&1; claude mcp add --scope user mosaic -- /Applications/Mosaic.app/mosaic mcp",
  );
});

test("Claude Desktop is set up from the app, showing the real config path", async () => {
  const user = userEvent.setup();
  const write = vi.spyOn(api, "writeClaudeDesktopConfig").mockResolvedValue({
    path: DESKTOP_PATH,
    state: { state: "configured" },
    tools: ["notes", "planner", "calendar", "workflows"],
  });
  render(<ConnectAiSection />);
  await screen.findByText("Mosaic isn't in Claude Desktop's settings yet.");
  expect(screen.getByRole("region", { name: `Or add by hand to ${DESKTOP_PATH}` })).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Add Mosaic to Claude Desktop" }));
  expect(write).toHaveBeenCalledOnce();
  await screen.findByText("Mosaic is set up in Claude Desktop.");
  expect(screen.getByText(/Saved\. Open Claude Desktop again/)).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Add Mosaic to Claude Desktop" })).toBeNull();
});

test("an older Desktop setup can be updated, and a write failure is shown", async () => {
  const user = userEvent.setup();
  setupStatus = {
    desktop: {
      path: DESKTOP_PATH,
      state: { state: "different", entry: { command: "mosaic", args: ["mcp"] } },
      tools: [],
    },
    claude_code: [],
  };
  vi.spyOn(api, "writeClaudeDesktopConfig").mockRejectedValue(new Error("Permission denied"));
  render(<ConnectAiSection />);
  await screen.findByText(/older Mosaic setup: mosaic mcp/);
  await user.click(screen.getByRole("button", { name: "Update Mosaic in Claude Desktop" }));
  expect((await screen.findAllByRole("alert")).some((a) => a.textContent === "Permission denied")).toBe(true);
});

test("Mosaic can be removed from Claude Desktop", async () => {
  const user = userEvent.setup();
  setupStatus = {
    desktop: {
      path: DESKTOP_PATH,
      state: { state: "configured" },
      tools: ["notes", "planner", "calendar", "workflows"],
    },
    claude_code: [],
  };
  const remove = vi.spyOn(api, "removeClaudeDesktopEntry").mockResolvedValue({
    path: DESKTOP_PATH,
    state: { state: "not-configured" },
    tools: [],
  });
  render(<ConnectAiSection />);
  await user.click(await screen.findByRole("button", { name: "Remove Mosaic from Claude Desktop" }));
  expect(remove).toHaveBeenCalledOnce();
  expect(await screen.findByText(/Removed\. Your other servers/)).toBeTruthy();
  expect(screen.getByRole("button", { name: "Add Mosaic to Claude Desktop" })).toBeTruthy();
});

test("registrations that hide the recommended one are listed with a fix", async () => {
  setupStatus = {
    desktop: null,
    claude_code: [
      {
        scope: "user",
        project: null,
        entry: { command: "/Applications/Mosaic.app/mosaic", args: ["mcp"] },
        problems: [],
      },
      {
        scope: "local",
        project: "/Users/me/code/site",
        entry: { command: "mosaic", args: ["--vault", "/old", "mcp"] },
        problems: ["shadows-user", "pins-vault", "not-absolute"],
      },
    ],
  };
  render(<ConnectAiSection />);
  await screen.findByText(/a Mosaic registration that can stop it/);
  expect(screen.getByText(/It is tied to one vault/)).toBeTruthy();
  const fix = screen.getByRole("region", { name: "Remove the local registration" });
  expect(within(fix).getByText("cd /Users/me/code/site && claude mcp remove --scope local mosaic")).toBeTruthy();
});

test("Test connection reports a server that works without a vault, and one that fails", async () => {
  const user = userEvent.setup();
  const probe = vi
    .spyOn(api, "testMcpConnection")
    .mockResolvedValueOnce({
      ok: true,
      server_version: "1",
      tools: 45,
      no_vault: "No Mosaic vault is open yet.",
      error: null,
      stderr: "",
    })
    .mockResolvedValueOnce({
      ok: false,
      server_version: null,
      tools: 0,
      no_vault: null,
      error: "the server exited before answering",
      stderr: "boom",
    });
  render(<ConnectAiSection />);
  const button = await screen.findByRole("button", { name: "Test connection" });
  await user.click(button);
  await screen.findByText(/The server works \(45 tools\), but no vault opens yet/);
  await user.click(button);
  await screen.findByText(/didn't respond correctly: the server exited before answering/);
  expect(screen.getByText("boom")).toBeTruthy();
  expect(probe).toHaveBeenCalledTimes(2);
});

test("without a bundled command no broken setup is offered", async () => {
  vi.spyOn(api, "cliInfo").mockResolvedValue({ path: null, link: "~/.local/bin/mosaic", installed: false });
  render(<ConnectAiSection />);
  await screen.findByText(/which this build doesn't include/);
  expect(screen.queryByRole("region", { name: "Run once in any terminal — all your projects" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Test connection" })).toBeNull();
});

test("turning off groups of tools changes the Claude Code command and what Claude Desktop gets", async () => {
  const user = userEvent.setup();
  const write = vi.spyOn(api, "writeClaudeDesktopConfig").mockResolvedValue({
    path: DESKTOP_PATH,
    state: { state: "configured" },
    tools: ["notes", "workflows"],
  });
  render(<ConnectAiSection />);
  const command = await screen.findByRole("region", { name: "Run once in any terminal — all your projects" });
  // Every group is on at first: the plain command, with no flag.
  expect(within(command).getByText(/-- \/Applications\/Mosaic\.app\/mosaic mcp$/)).toBeTruthy();
  const group = screen.getByRole("region", { name: "Tools Claude gets" });
  await user.click(within(group).getByRole("switch", { name: "Calendar" }));
  await user.click(within(group).getByRole("switch", { name: "Board and to-dos" }));
  // The flag comes after `--`, so it reaches `mosaic mcp` rather than `claude`.
  expect(within(command).getByText(/-- \/Applications\/Mosaic\.app\/mosaic mcp --tools notes,workflows$/)).toBeTruthy();
  const byHand = screen.getByRole("region", { name: `Or add by hand to ${DESKTOP_PATH}` });
  expect(byHand.textContent).toContain('"--tools"');
  expect(byHand.textContent).toContain('"notes,workflows"');
  await user.click(screen.getByRole("button", { name: "Add Mosaic to Claude Desktop" }));
  expect(write).toHaveBeenCalledWith(["notes", "workflows"]);
  await screen.findByText("Mosaic is set up in Claude Desktop with: Notes and files, Agents and workflows.");
  expect(screen.queryByRole("button", { name: "Update Mosaic in Claude Desktop" })).toBeNull();
});

test("the last group of tools cannot be turned off", async () => {
  const user = userEvent.setup();
  render(<ConnectAiSection />);
  const group = await screen.findByRole("region", { name: "Tools Claude gets" });
  for (const name of ["Notes and files", "Board and to-dos", "Calendar"]) {
    await user.click(within(group).getByRole("switch", { name }));
  }
  const last = within(group).getByRole("switch", { name: "Agents and workflows" });
  expect(last).toHaveProperty("disabled", true);
  expect(last.getAttribute("aria-checked")).toBe("true");
});

test("a limited Claude Desktop setup sets the switches, and a new choice offers an update", async () => {
  const user = userEvent.setup();
  setupStatus = {
    desktop: { path: DESKTOP_PATH, state: { state: "configured" }, tools: ["notes"] },
    claude_code: [],
  };
  const write = vi.spyOn(api, "writeClaudeDesktopConfig").mockResolvedValue({
    path: DESKTOP_PATH,
    state: { state: "configured" },
    tools: ["notes", "calendar"],
  });
  render(<ConnectAiSection />);
  await screen.findByText("Mosaic is set up in Claude Desktop with: Notes and files.");
  const group = screen.getByRole("region", { name: "Tools Claude gets" });
  const calendar = within(group).getByRole("switch", { name: "Calendar" });
  expect(calendar.getAttribute("aria-checked")).toBe("false");
  expect(within(group).getByRole("switch", { name: "Notes and files" }).getAttribute("aria-checked")).toBe("true");
  // In step with what Claude Desktop has: nothing to update.
  expect(screen.queryByRole("button", { name: "Update Mosaic in Claude Desktop" })).toBeNull();
  await user.click(calendar);
  expect(screen.getByText(/differs from what Claude Desktop has/)).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Update Mosaic in Claude Desktop" }));
  expect(write).toHaveBeenCalledWith(["notes", "calendar"]);
  await screen.findByText("Mosaic is set up in Claude Desktop with: Notes and files, Calendar.");
  expect(screen.queryByText(/differs from what Claude Desktop has/)).toBeNull();
});

test("another skill named mosaic is reported and offered no install, update or removal", async () => {
  vi.mocked(api.skillStatus).mockResolvedValue({ path: SKILL_PATH, state: "foreign" });
  render(<ConnectAiSection />);
  const skill = await screen.findByRole("region", { name: "Skill for Claude Code" });
  await within(skill).findByText(/another skill named mosaic, which Mosaic didn't write/);
  expect(within(skill).queryByRole("button")).toBeNull();
});

test("the skill for Claude Code is installed, updated and removed from the app", async () => {
  const user = userEvent.setup();
  vi.mocked(api.skillStatus).mockResolvedValue({ path: SKILL_PATH, state: "outdated" });
  const install = vi
    .spyOn(api, "installSkill")
    .mockRejectedValueOnce(new Error("Permission denied"))
    .mockResolvedValue({ path: SKILL_PATH, state: "current" });
  const remove = vi.spyOn(api, "removeSkill").mockResolvedValue({ path: SKILL_PATH, state: "missing" });
  render(<ConnectAiSection />);
  const skill = await screen.findByRole("region", { name: "Skill for Claude Code" });
  await within(skill).findByText(/is not this version's/);
  await user.click(within(skill).getByRole("button", { name: "Update the skill" }));
  expect(await within(skill).findByRole("alert")).toHaveProperty("textContent", "Permission denied");
  await user.click(within(skill).getByRole("button", { name: "Update the skill" }));
  await within(skill).findByText(`Installed in ${SKILL_PATH}.`);
  expect(install).toHaveBeenCalledTimes(2);
  expect(within(skill).queryByRole("alert")).toBeNull();
  expect(within(skill).queryByRole("button", { name: /Update|Install/ })).toBeNull();
  await user.click(within(skill).getByRole("button", { name: "Remove the skill" }));
  await within(skill).findByText("Not installed.");
  expect(remove).toHaveBeenCalledOnce();
  expect(within(skill).getByRole("button", { name: "Install the skill" })).toBeTruthy();
  expect(within(skill).queryByRole("button", { name: "Remove the skill" })).toBeNull();
});
