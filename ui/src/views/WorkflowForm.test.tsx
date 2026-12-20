// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { api } from "../ipc/api";
import { hasDraft, leaveDraft } from "../state/drafts";
import { useAttention } from "../state/attention";
import { useUi } from "../state/ui";
import { useVault } from "../state/vault";
import { DEFAULT_VAULT_PREFS, useVaultPreferences } from "../state/vaultPreferences";
import { parse as parseYaml } from "yaml";
import type { Agent } from "../ipc/types";
import { mayChange, SHELL_WARNING, WorkflowForm } from "./WorkflowForm";
import { isScopeEntry } from "./workflowPresentation";
import { galleryWorkflow } from "../workflows/gallery";

beforeEach(() => {
  useAttention.setState({ agents: [], refresh: vi.fn().mockResolvedValue(undefined) });
  useVault.setState({
    vault: { root: "/vault", name: "Vault", history_warning: null },
    entries: [],
    refresh: vi.fn().mockResolvedValue(undefined),
  });
  useVaultPreferences.setState({ root: "/vault", value: DEFAULT_VAULT_PREFS, error: null });
  useUi.setState({ ask: vi.fn().mockResolvedValue(false), openView: vi.fn() });
  vi.spyOn(api, "create").mockResolvedValue({ path: "Agents/Review.md", hash: "created" });
  vi.spyOn(api, "mirrorAgents").mockResolvedValue({ written: [], removed: [], skipped: [] });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});
async function fill() {
  const user = userEvent.setup();
  await user.type(screen.getByLabelText("Name"), "Review");
  await user.type(screen.getByLabelText("Instructions"), "Summarize the vault");
  return user;
}

test("invalid fields receive focus and their associated explanation", async () => {
  const user = userEvent.setup();
  render(<WorkflowForm />);
  await user.click(screen.getByRole("button", { name: "Create workflow" }));
  expect(document.activeElement).toBe(screen.getByLabelText("Instructions"));
  expect(screen.getByLabelText("Instructions").getAttribute("aria-invalid")).toBe("true");
  expect(screen.getByRole("alert").textContent).toContain("Describe what the agent should do");
  await user.type(screen.getByLabelText("Instructions"), "Summarize");
  await user.click(screen.getByRole("button", { name: "Create workflow" }));
  expect(document.activeElement).toBe(screen.getByLabelText("Name"));
  expect(api.create).not.toHaveBeenCalled();
});

test("switch-only edits participate in draft confirmation", async () => {
  const user = userEvent.setup();
  render(<WorkflowForm />);
  await user.click(screen.getByRole("switch", { name: "Run on a schedule" }));
  expect(hasDraft("mosaic:new-workflow")).toBe(true);
  expect(await leaveDraft("mosaic:new-workflow")).toBe(false);
  expect(useUi.getState().ask).toHaveBeenCalledWith(expect.objectContaining({ title: "Discard workflow changes?" }));
});

test("pending saves disable edits and stop later effects if the vault changes", async () => {
  let finish!: () => void;
  vi.mocked(api.create).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = () => resolve({ path: "Agents/Review.md", hash: "created" });
      }),
  );
  const done = vi.fn();
  render(<WorkflowForm onDone={done} />);
  const user = await fill();
  await user.click(screen.getByRole("button", { name: "Create workflow" }));
  expect(screen.getByLabelText("Instructions").matches(":disabled")).toBe(true);
  expect(screen.getByRole("switch", { name: "Run on a schedule" }).matches(":disabled")).toBe(true);
  expect(screen.getByRole("button", { name: "Cancel" })).toHaveProperty("disabled", true);
  expect(await leaveDraft("mosaic:new-workflow")).toBe(false);
  expect(useUi.getState().ask).not.toHaveBeenCalled();
  expect(api.create).toHaveBeenCalledWith("Agents/Review.md", expect.any(String), expect.any(String));
  act(() => useVault.setState({ vault: { root: "/other", name: "Other", history_warning: null } }));
  await act(async () => finish());
  expect(api.mirrorAgents).not.toHaveBeenCalled();
  expect(done).not.toHaveBeenCalled();
});

test("failed saves retain the draft and a retry completes without running the workflow", async () => {
  vi.mocked(api.create).mockRejectedValueOnce(new Error("Write refused"));
  const run = vi.spyOn(api, "tesseraRun");
  const done = vi.fn();
  render(<WorkflowForm onDone={done} />);
  const user = await fill();
  await user.click(screen.getByRole("button", { name: "Create workflow" }));
  expect(screen.getByRole("alert").textContent).toBe("Write refused");
  expect(screen.getByLabelText("Instructions")).toHaveProperty("value", "Summarize the vault");
  expect(hasDraft("mosaic:new-workflow")).toBe(true);
  await user.click(screen.getByRole("button", { name: "Create workflow" }));
  await waitFor(() => expect(done).toHaveBeenCalledOnce());
  expect(run).not.toHaveBeenCalled();
  expect(hasDraft("mosaic:new-workflow")).toBe(false);
});

test("the Board and calendar switch adds the planner scope without opening folder access", async () => {
  render(<WorkflowForm onDone={vi.fn()} />);
  const user = await fill();
  await user.click(screen.getByRole("switch", { name: "Can change Board and calendar" }));
  await user.click(screen.getByRole("button", { name: "Create workflow" }));
  await waitFor(() => expect(api.create).toHaveBeenCalledOnce());
  const content = vi.mocked(api.create).mock.calls[0][1] as string;
  // A string, not the mapping YAML would read from an unquoted `planner:`.
  const props = parseYaml(/^---\n([\s\S]*?)\n---/.exec(content)![1]);
  expect(props["may-change"]).toEqual(["planner:"]);
});

test("mayChange keeps folders and scopes apart", () => {
  expect(mayChange(["Daily"], ["planner:"])).toEqual(["Daily", "planner:"]);
  expect(isScopeEntry("planner:")).toBe(true);
  expect(isScopeEntry("Daily")).toBe(false);
});

const writable = (content: string) =>
  vi
    .spyOn(api, "read")
    .mockResolvedValue({ path: "Agents/a.md", kind: "markdown", size: 1, mtime: 1, hash: "h", content, review: null });
const existing = (overrides: Partial<Agent> = {}): Agent => ({
  name: "a",
  title: "A",
  description: "",
  path: "Agents/a.md",
  skill_folder: false,
  schedule: null,
  on: [],
  model: null,
  may_change: [],
  web: false,
  run_on: [],
  run_on_unknown: [],
  ask: null,
  instructions: "Do it",
  ...overrides,
});
const frontOf = (content: string) => parseYaml(/^---\n([\s\S]*?)\n---/.exec(content)![1]);

test("the Run on this section sits between the work and the triggers, all off for a new workflow", () => {
  render(<WorkflowForm />);
  const headings = screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent);
  expect(headings.slice(0, 3)).toEqual(["The work", "Run on this", "When to run"]);
  for (const name of ["Notes", "Selected text", "Board tasks"])
    expect(screen.getByRole("checkbox", { name })).toHaveProperty("checked", false);
  expect(screen.getByLabelText("Question to ask first (optional)")).toHaveProperty("value", "");
  expect(screen.getByRole("group", { name: "Show this workflow in the menu of:" })).toBeTruthy();
});

test("a new workflow saves its kinds and question", async () => {
  render(<WorkflowForm onDone={vi.fn()} />);
  const user = await fill();
  await user.click(screen.getByRole("checkbox", { name: "Selected text" }));
  await user.click(screen.getByRole("checkbox", { name: "Notes" }));
  await user.type(screen.getByLabelText("Question to ask first (optional)"), "Language: which?");
  await user.click(screen.getByRole("button", { name: "Create workflow" }));
  await waitFor(() => expect(api.create).toHaveBeenCalledOnce());
  const props = frontOf(vi.mocked(api.create).mock.calls[0][1] as string);
  expect(props["run-on"]).toEqual(["note", "selection"]);
  expect(props.ask).toBe("Language: which?");
});

test("saving keeps run-on values Mosaic doesn't know, and warns without blocking", async () => {
  const agent = existing({ run_on: ["note"], run_on_unknown: ["folder"] });
  useAttention.setState({ agents: [agent] });
  writable("---\nname: a\nrun-on: [note, folder]\n---\nDo it");
  vi.spyOn(api, "write").mockResolvedValue({ path: agent.path, hash: "n", review: null });
  const user = userEvent.setup();
  render(<WorkflowForm agent={agent} onDone={vi.fn()} />);
  expect(screen.getByText('Unknown "run-on" value: folder. The rest of this workflow still works.')).toBeTruthy();
  await waitFor(() => expect(api.read).toHaveBeenCalled());
  await user.click(screen.getByRole("checkbox", { name: "Notes" }));
  await user.click(screen.getByRole("button", { name: "Save changes" }));
  await waitFor(() => expect(api.write).toHaveBeenCalled());
  expect(frontOf(vi.mocked(api.write).mock.calls[0][1] as string)["run-on"]).toEqual(["folder"]);
});

test("saving without touching the section keeps a hand-written run-on and ask", async () => {
  const agent = existing({ run_on: ["task"], ask: "Line one\nLine two" });
  const content = "---\nname: a\nrun_on: task\nask: |\n  Line one\n  Line two\n---\nDo it";
  useAttention.setState({ agents: [agent] });
  writable(content);
  vi.spyOn(api, "write").mockResolvedValue({ path: agent.path, hash: "n", review: null });
  const user = userEvent.setup();
  render(<WorkflowForm agent={agent} onDone={vi.fn()} />);
  await waitFor(() => expect(api.read).toHaveBeenCalled());
  await user.type(screen.getByLabelText("Model"), "{Escape}");
  await user.click(screen.getByRole("button", { name: "Save changes" }));
  await waitFor(() => expect(api.write).toHaveBeenCalled());
  const props = frontOf(vi.mocked(api.write).mock.calls[0][1] as string);
  expect(props.run_on).toBe("task");
  expect(props.ask).toBe("Line one\nLine two\n");
});

test("Board tasks without the planner scope says the task can be read but not changed", async () => {
  const user = userEvent.setup();
  render(<WorkflowForm />);
  const hint = "This workflow can read the task but not change it.";
  expect(screen.queryByText(hint)).toBeNull();
  await user.click(screen.getByRole("checkbox", { name: "Board tasks" }));
  expect(screen.getByText(hint)).toBeTruthy();
  await user.click(screen.getByRole("switch", { name: "Can change Board and calendar" }));
  expect(screen.queryByText(hint)).toBeNull();
});

test("the shell switch writes shell: on and warns what commands can do", async () => {
  render(<WorkflowForm onDone={vi.fn()} />);
  const user = await fill();
  const shell = screen.getByRole("switch", { name: "Shell commands" });
  expect(shell.getAttribute("aria-checked")).toBe("false");
  expect(screen.queryByText(SHELL_WARNING)).toBeNull();
  await user.click(shell);
  const warning = screen.getByText(SHELL_WARNING);
  for (const risk of [
    "run as you",
    "any file",
    "hidden folders",
    "secrets even with web access off",
    "Claude Code settings",
    "folder rules, history, review and Undo",
  ])
    expect(warning.textContent).toContain(risk);
  expect(shell.getAttribute("aria-describedby")).toContain(warning.parentElement!.id);
  await user.click(screen.getByRole("button", { name: "Create workflow" }));
  await waitFor(() => expect(api.create).toHaveBeenCalledOnce());
  const content = vi.mocked(api.create).mock.calls[0][1] as string;
  expect(content).toContain("shell: on");
  expect(frontOf(content).web).toBeUndefined();
});

test("the shell switch is off and explained for note-created triggers, and both are refused", async () => {
  render(<WorkflowForm onDone={vi.fn()} />);
  const user = await fill();
  await user.click(screen.getByRole("switch", { name: "Run when a Markdown note is created" }));
  const shell = screen.getByRole("switch", { name: "Shell commands" });
  expect(shell).toHaveProperty("disabled", true);
  expect(screen.getByText(/Not available with “Run when a Markdown note is created”/)).toBeTruthy();

  // A hand-written definition that has both can still be switched off, and isn't saved as it is.
  cleanup();
  const agent = existing({ shell: true, on: ["created in Inbox/"] });
  useAttention.setState({ agents: [agent] });
  writable("---\nname: a\non: created in Inbox/\nshell: on\n---\nDo it");
  vi.spyOn(api, "write").mockResolvedValue({ path: agent.path, hash: "n", review: null });
  render(<WorkflowForm agent={agent} onDone={vi.fn()} />);
  await waitFor(() => expect(api.read).toHaveBeenCalled());
  const both = screen.getByRole("switch", { name: "Shell commands" });
  expect(both).toHaveProperty("disabled", false);
  await user.click(screen.getByRole("button", { name: "Save changes" }));
  expect((await screen.findByRole("alert")).textContent).toContain("Turn off shell commands or note-created triggers");
  expect(api.write).not.toHaveBeenCalled();
  await user.click(both);
  await user.click(screen.getByRole("button", { name: "Save changes" }));
  await waitFor(() => expect(api.write).toHaveBeenCalledOnce());
  expect(frontOf(vi.mocked(api.write).mock.calls[0][1] as string).shell).toBeUndefined();
});

test("a ready-made workflow fills in every field, and saves as the person left it", async () => {
  const approve = vi.spyOn(api, "tesseraApprove").mockResolvedValue(undefined as never);
  const template = galleryWorkflow("weekly-review")!;
  render(<WorkflowForm template={template} onDone={vi.fn()} />);
  expect(screen.getByText(/Starts from the ready-made workflow/).textContent).toContain("Weekly review");
  expect(screen.getByLabelText("Name")).toHaveProperty("value", "Weekly review");
  expect(screen.getByLabelText("Instructions")).toHaveProperty("value", template.instructions);
  expect(screen.getByRole("switch", { name: "Run on a schedule" }).getAttribute("aria-checked")).toBe("true");
  expect(screen.getByLabelText("Schedule")).toHaveProperty("value", "fri");
  expect(screen.getByLabelText("Local time")).toHaveProperty("value", "16:00");
  expect(screen.getByLabelText("Review behavior")).toHaveProperty("value", "folders");
  expect(screen.getByRole("switch", { name: "Shell commands" }).getAttribute("aria-checked")).toBe("false");
  const user = userEvent.setup();
  // The person changes what they like before saving.
  await user.selectOptions(screen.getByLabelText("Schedule"), "thu");
  await user.click(screen.getByRole("button", { name: "Create workflow" }));
  await waitFor(() => expect(api.create).toHaveBeenCalledOnce());
  const [path, content] = vi.mocked(api.create).mock.calls[0] as [string, string];
  expect(path).toBe("Agents/Weekly review.md");
  const props = frontOf(content);
  expect(props).toEqual({
    description: template.description,
    schedule: "thu 16:00",
    "may-change": ["Reviews"],
  });
  expect(content.slice(content.indexOf("\n---\n") + 5).trim()).toBe(template.instructions);
  await waitFor(() => expect(approve).toHaveBeenCalledOnce());
});

test("ready-made workflows fill in the menu, the question, the planner and the daily notes folder", () => {
  useVaultPreferences.setState({ value: { ...DEFAULT_VAULT_PREFS, daily_folder: "Journal" } });
  const { unmount } = render(<WorkflowForm template={galleryWorkflow("morning-plan")!} />);
  expect(screen.getByLabelText("Review behavior")).toHaveProperty("value", "folders");
  expect(screen.getByRole("group", { name: "May change without review" }).textContent).toContain("Journal");
  expect(screen.getByLabelText("Schedule")).toHaveProperty("value", "weekdays");
  unmount();
  render(<WorkflowForm template={galleryWorkflow("rewrite-selection")!} />);
  expect(screen.getByRole("checkbox", { name: "Selected text" })).toHaveProperty("checked", true);
  expect(screen.getByRole("checkbox", { name: "Notes" })).toHaveProperty("checked", false);
  expect(screen.getByLabelText("Question to ask first (optional)")).toHaveProperty(
    "value",
    "Shorter, clearer or more formal?",
  );
  expect(screen.getByLabelText("Review behavior")).toHaveProperty("value", "all");
  cleanup();
  render(<WorkflowForm template={galleryWorkflow("break-down-task")!} />);
  expect(screen.getByRole("checkbox", { name: "Board tasks" })).toHaveProperty("checked", true);
  expect(screen.getByRole("switch", { name: "Can change Board and calendar" }).getAttribute("aria-checked")).toBe(
    "true",
  );
  cleanup();
  render(<WorkflowForm template={galleryWorkflow("inbox-triage")!} />);
  expect(screen.getByRole("switch", { name: "Run when a Markdown note is created" }).getAttribute("aria-checked")).toBe(
    "true",
  );
});

test("the dev-server workflow says it needs shell commands, which stay off until the person turns them on", async () => {
  render(<WorkflowForm template={galleryWorkflow("dev-server")!} onDone={vi.fn()} />);
  const note = screen.getByText(/This workflow needs Shell commands/);
  expect(note.textContent).toContain("Mosaic never stops the server");
  const shell = screen.getByRole("switch", { name: "Shell commands" });
  expect(shell.getAttribute("aria-checked")).toBe("false");
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Create workflow" }));
  await waitFor(() => expect(api.create).toHaveBeenCalledOnce());
  const content = vi.mocked(api.create).mock.calls[0][1] as string;
  expect(frontOf(content).shell).toBeUndefined();
  expect(frontOf(content).ask).toBe("Which project folder (full path) and start command?");
});

test("the dev-server workflow saves shell: on once the person turns it on", async () => {
  render(<WorkflowForm template={galleryWorkflow("dev-server")!} onDone={vi.fn()} />);
  const user = userEvent.setup();
  await user.click(screen.getByRole("switch", { name: "Shell commands" }));
  expect(screen.queryByText(/This workflow needs Shell commands/)).toBeNull();
  expect(screen.getByText(SHELL_WARNING)).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Create workflow" }));
  await waitFor(() => expect(api.create).toHaveBeenCalledOnce());
  expect(vi.mocked(api.create).mock.calls[0][1]).toContain("shell: on");
});

test("a workflow title with < and markup shows as written, the rest of the sentence still bold and code", async () => {
  for (const title of ["Inbox <-> Board", "<b>x</b>"]) {
    const agent = existing({ title });
    useAttention.setState({ agents: [agent] });
    writable("---\nname: a\n---\nDo it");
    render(<WorkflowForm agent={agent} onDone={vi.fn()} />);
    const strong = await screen.findByText(title, { selector: "strong" });
    expect(strong.closest("div,p")?.querySelector("code")?.textContent).toBe("Agents/a.md");
    cleanup();
  }
});
