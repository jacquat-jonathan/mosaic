import { beforeEach, describe, expect, it, vi } from "vitest";
import { mockCommands, resetMock } from "../ipc/mock";
import { useUi } from "../state/ui";
import { mayChange, workflowContent } from "../views/WorkflowForm";
import { RUN_ON_KINDS } from "../views/workflowPresentation";
import { DAILY_FOLDER, galleryWorkflow, templatePermissions, templateSource, WORKFLOW_GALLERY } from "./gallery";
import { openWorkflowGallery } from "./galleryPicker";

/** What the form writes for a template it was filled in from, saved as it is. */
function saved(id: string, dailyFolder = "Daily") {
  const t = galleryWorkflow(id)!;
  const { review, folders, scopes } = templatePermissions(t, dailyFolder);
  return workflowContent(
    templateSource(t),
    t.schedule ?? null,
    t.on ?? [],
    null,
    mayChange(review ? [] : folders, scopes),
    t.instructions,
    false,
    { runOn: t.runOn ?? [], ask: t.ask ?? "" },
    false,
  );
}

describe("ready-made workflows", () => {
  beforeEach(() => resetMock());

  it("are the eleven agreed ones, each complete", () => {
    expect(WORKFLOW_GALLERY.map((t) => t.title)).toEqual([
      "Morning plan",
      "End of day",
      "Weekly review",
      "Inbox triage",
      "Meeting notes → tasks",
      "Break down a task",
      "Stale tasks",
      "Link this note",
      "Note → mind map",
      "Rewrite selection",
      "Start a dev server",
    ]);
    expect(new Set(WORKFLOW_GALLERY.map((t) => t.id)).size).toBe(WORKFLOW_GALLERY.length);
    for (const t of WORKFLOW_GALLERY) {
      expect(t.description, t.id).not.toContain("\n");
      expect(t.instructions.trim().length, t.id).toBeGreaterThan(100);
      // No template turns on shell commands; only the dev server needs them, and says so.
      expect(t.shell, t.id).toBe(false);
      expect(!!t.needsShell, t.id).toBe(t.id === "dev-server");
      if (t.schedule) expect(t.schedule, t.id).toMatch(/^(daily|weekdays|mon|tue|wed|thu|fri|sat|sun) \d{2}:\d{2}$/);
      for (const event of t.on ?? []) expect(event, t.id).toMatch(/^created in [^/]+\/$/);
      for (const kind of t.runOn ?? []) expect(RUN_ON_KINDS, t.id).toContain(kind);
      // Reviewed: no folder it may change without review.
      if (t.review)
        expect(
          t.mayChange.every((e) => e.endsWith(":")),
          t.id,
        ).toBe(true);
    }
  });

  it("name the tools and folders runs use", () => {
    const text = (id: string) => galleryWorkflow(id)!.instructions;
    expect(text("weekly-review")).toContain("query `modified>=today-7`");
    expect(text("weekly-review")).toContain("Reviews/<YYYY>-W<ww>.md");
    expect(text("end-of-day")).toContain("list_ai_activity with since");
    expect(text("morning-plan")).toContain("get_planner_calendar");
    expect(text("stale-tasks")).toContain("list_planner_tasks");
    expect(text("note-mind-map")).toContain("render");
    expect(text("dev-server")).toContain("nohup");
    expect(text("dev-server")).toContain("kill <PID>");
    expect(galleryWorkflow("dev-server")!.needsShell).toContain("Mosaic never stops the server");
    // Only this note is changed, and list_planner_tasks gets no arguments it doesn't take.
    expect(text("link-note")).not.toMatch(/link_mention|list_unlinked_mentions/);
    // Ranked candidates first, then the model's own judgement of titles and first lines.
    expect(text("link-note")).toContain("similar_notes (limit 20)");
    expect(text("link-note")).toMatch(/share no words/);
    expect(text("break-down-task")).not.toContain("list_planner_tasks (");
    // Outside a workflow run (an MCP prompt, a chat) there is no date block: each says what to do then.
    for (const t of WORKFLOW_GALLERY)
      if (t.instructions.includes("top of this prompt"))
        expect(t.instructions, t.id).toMatch(/if (there is none|it isn't there)/);
    expect(text("morning-plan")).toContain("get_vault_preferences");
  });

  it("fill in the daily notes folder, and review everything when it is the vault root", () => {
    const morning = galleryWorkflow("morning-plan")!;
    expect(morning.mayChange).toEqual([DAILY_FOLDER]);
    expect(templatePermissions(morning, "Journal/")).toEqual({ review: false, folders: ["Journal"], scopes: [] });
    expect(templatePermissions(morning, "")).toEqual({ review: true, folders: [], scopes: [] });
    expect(templatePermissions(galleryWorkflow("meeting-tasks")!, "Daily")).toEqual({
      review: true,
      folders: [],
      scopes: ["planner:"],
    });
  });

  it("save as definitions the app reads back as they were meant", async () => {
    for (const t of WORKFLOW_GALLERY) {
      const path = `Agents/${t.title}.md`;
      await mockCommands.createFile(path, saved(t.id, "Journal"), "");
      const agent = (await mockCommands.agents()).find((a) => a.path === path);
      expect(agent, t.id).toBeDefined();
      if (!agent) continue;
      const { review, folders, scopes } = templatePermissions(t, "Journal");
      expect(agent.definition_error ?? null, t.id).toBeNull();
      expect(agent.description, t.id).toBe(t.description);
      expect(agent.schedule, t.id).toBe(t.schedule ?? null);
      expect(agent.on, t.id).toEqual(t.on ?? []);
      expect(agent.run_on, t.id).toEqual(t.runOn ?? []);
      expect(agent.run_on_unknown, t.id).toEqual([]);
      expect(agent.ask, t.id).toBe(t.ask ?? null);
      expect(agent.may_change, t.id).toEqual([...(review ? [] : folders), ...scopes]);
      expect(agent.shell, t.id).toBe(false);
      expect(agent.web, t.id).toBe(false);
      expect(agent.instructions, t.id).toBe(t.instructions.trim());
    }
  });

  it("Morning plan and End of day fill the planning template's sections, or add them", () => {
    const morning = galleryWorkflow("morning-plan")!.instructions;
    expect(morning).toContain('If the note already has a "## Today" heading');
    expect(morning).toContain("If it has none, add the section");
    expect(morning).toContain("Never add a second");
    const evening = galleryWorkflow("end-of-day")!.instructions;
    expect(evening).toContain('If the note already has a "## End of day" heading');
    expect(evening).toContain("If it has none, add the section at the end of the note");
  });

  it("are offered in a picker that opens the form filled in", async () => {
    const openPicker = vi.fn();
    const openView = vi.fn();
    useUi.setState({ openPicker, openView });
    await openWorkflowGallery();
    const spec = openPicker.mock.calls[0][0];
    expect(spec.items).toHaveLength(11);
    expect(spec.items[2]).toEqual({
      id: "weekly-review",
      label: "Weekly review",
      detail: galleryWorkflow("weekly-review")!.description,
    });
    spec.onPick(spec.items[2]);
    expect(openView).toHaveBeenCalledWith("new-workflow", "weekly-review");
  });
});
