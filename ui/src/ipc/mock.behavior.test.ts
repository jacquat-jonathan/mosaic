// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  IcalImportPreview,
  PlannerEpic,
  PlannerEvent,
  PlannerTask,
  PlannerWorkSession,
  TemplatePreview,
} from "./types";
import { finishMockRun, mockCommands, mockInvoke, mockPropose } from "./mock";
import { M } from "./mock/state";

// Seed the mock's relative daily notes before import so fixed-format fixtures stay deterministic.
const fixtureTime = vi.hoisted(() => {
  const time = "2026-10-28T12:00:00Z";
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(time));
  return time;
});

const invoke = <T>(cmd: string, args: Record<string, unknown> = {}) => mockInvoke(cmd, args) as Promise<T>;
const rejects = (cmd: string, args: Record<string, unknown>, code: string) =>
  expect(mockInvoke(cmd, args)).rejects.toMatchObject({ code });

// Queries must use the same day as the seeded notes after the previous test restores real timers.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(fixtureTime));
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("browser mock file and query behavior", () => {
  it("validates paths and exercises create, copy, import, list, read and delete operations", async () => {
    expect(await mockCommands.currentVault()).toBeNull();
    await invoke("open_vault", { path: "/mock/vault" });
    expect(await mockCommands.currentVault()).toMatchObject({ root: "/mock/vault" });
    expect(await mockCommands.lastVault()).toBeNull();
    expect(await mockCommands.recentVaults()).toHaveLength(3);
    await mockCommands.forgetVault("unused");

    await rejects("create_file", { path: "/absolute.md", content: "", root: null }, "invalid_path");
    await rejects("create_file", { path: "a/../escape.md", content: "", root: null }, "invalid_path");
    await rejects("create_file", { path: ".hidden/note.md", content: "", root: null }, "invalid_path");
    await rejects("create_file", { path: "wrong.md", content: "", generation: "999" }, "stale_session");

    await invoke("make_dir", { path: "Coverage/Nested" });
    await invoke("create_file", { path: "Coverage/Nested/a.md", content: "Alpha #one", root: "/mock/vault" });
    await rejects(
      "create_file",
      { path: "Coverage/Nested/a.md", content: "duplicate", root: "/mock/vault" },
      "already_exists",
    );
    await invoke("copy_path", { from: "Coverage/Nested/a.md", to: "Coverage/copy.md" });
    await rejects("copy_path", { from: "missing.md", to: "Coverage/nope.md" }, "not_found");
    await rejects("copy_path", { from: "Coverage/Nested/a.md", to: "Coverage/copy.md" }, "already_exists");

    const flat = await invoke<Array<{ path: string; is_dir: boolean }>>("list_dir", {
      dir: "Coverage",
      recursive: false,
    });
    expect(flat.map((entry) => entry.path)).toEqual(["Coverage/Nested", "Coverage/copy.md"]);
    expect(await invoke<Array<{ path: string }>>("list_dir", { dir: "Coverage", recursive: true })).toHaveLength(3);
    const text = await invoke<{ content: string; kind: string; hash: string }>("read_file", {
      path: "Coverage/Nested/a.md",
    });
    expect(text).toMatchObject({ content: "Alpha #one", kind: "markdown" });
    await rejects("read_file", { path: "Coverage/missing.md" }, "not_found");

    const bytes = new TextEncoder().encode("hello");
    await invoke("import_file", { path: "Coverage/data.txt", bytes });
    await invoke("import_file", { path: "Coverage/data.txt", bytes });
    await invoke("import_file", { path: "Coverage/pixel.png", bytes: new Uint8Array([1, 2, 3]) });
    expect(await invoke<string>("read_raw", { path: "Coverage/data 1.txt" })).toBe("hello");
    expect(await invoke<string>("read_raw", { path: "Coverage/pixel.png" })).toContain("data:image/png;base64");
    expect(await invoke<{ content: null }>("read_file", { path: "Coverage/pixel.png" })).toMatchObject({
      content: null,
    });
    await rejects("read_raw", { path: "Coverage/no.raw" }, "not_found");
    await rejects("unknown_command", {}, "invalid");

    // Like core: a binary file's history has no text to show or restore, kept bytes or not; its
    // move to the Trash is undone from the deletion's operation.
    const trashed = await invoke<{ operation: number }>("delete_path", { path: "Coverage/pixel.png" });
    const [deleted] = await invoke<{ id: number; action: string }[]>("file_history", { path: "Coverage/pixel.png" });
    expect(deleted.action).toBe("deleted");
    await rejects("version_content", { id: deleted.id }, "not_found");
    await rejects("restore_version", { path: "Coverage/pixel.png", id: deleted.id, expectedHash: null }, "not_found");
    await invoke("undo_operation", { id: trashed.operation });
    const [restored] = await invoke<{ id: number; action: string }[]>("file_history", { path: "Coverage/pixel.png" });
    expect(restored.action).toBe("restored");
    await rejects("restore_version", { path: "Coverage/pixel.png", id: restored.id, expectedHash: null }, "not_found");

    await invoke("delete_path", { path: "Coverage/Nested" });
    await rejects("delete_path", { path: "Coverage/Nested" }, "not_found");
  });

  it("handles optimistic writes, renames, links, search metadata and history", async () => {
    const created = await invoke<{ hash: string }>("write_file", {
      path: "Coverage target.md",
      content: "# Coverage target\n",
      expectedHash: null,
      root: "/mock/vault",
    });
    await invoke("write_file", {
      path: "Coverage source.md",
      content: "Coverage target is plain here.\n[[Coverage target]] and ![[Coverage target]].\n",
      expectedHash: null,
      root: "/mock/vault",
    });
    await rejects(
      "write_file",
      { path: "Coverage target.md", content: "stale", expectedHash: "bad", root: "/mock/vault" },
      "conflict",
    );
    await invoke("write_file", {
      path: "Coverage target.md",
      content: "# Updated\n",
      expectedHash: created.hash,
      root: "/mock/vault",
    });

    expect(await invoke<Array<unknown>>("search", { query: "", limit: 10 })).toEqual([]);
    expect(await invoke<Array<{ path: string }>>("search", { query: "updated", limit: 1 })).toHaveLength(1);
    expect(await invoke<Array<{ path: string }>>("backlinks", { path: "Coverage target.md" })).toHaveLength(2);
    expect(await invoke<Array<unknown>>("unlinked_mentions", { path: "Coverage target.md" })).toHaveLength(0);

    await invoke("create_file", {
      path: "Coverage mention.md",
      content: "A Coverage target mention without a link.",
      root: "/mock/vault",
    });
    const mentions = await invoke<Array<{ line: number; text: string }>>("unlinked_mentions", {
      path: "Coverage target.md",
    });
    expect(mentions).toHaveLength(1);
    await invoke("link_mention", {
      source: "Coverage mention.md",
      line: mentions[0].line,
      text: mentions[0].text,
      target: "Coverage target.md",
    });
    expect(await invoke<string>("read_raw", { path: "Coverage mention.md" })).toContain("[[Coverage target]]");

    await invoke("create_file", {
      path: "Coverage alias.md",
      content: "A shorter label.",
      root: "/mock/vault",
    });
    await invoke("link_mention", {
      source: "Coverage alias.md",
      line: 1,
      text: "shorter",
      target: "Coverage target.md",
    });
    expect(await invoke<string>("read_raw", { path: "Coverage alias.md" })).toContain("[[Coverage target|shorter]]");

    const renamed = await invoke<{ path: string; updated_links_in: string[] }>("rename_path", {
      from: "Coverage target.md",
      to: "Coverage renamed.md",
    });
    expect(renamed.path).toBe("Coverage renamed.md");
    await rejects("rename_path", { from: "missing.md", to: "new.md" }, "not_found");
    await rejects("rename_path", { from: "Coverage renamed.md", to: "Welcome.md" }, "already_exists");
    await invoke("make_dir", { path: "Coverage folder" });
    await rejects("rename_path", { from: "Coverage folder", to: "Coverage folder/inside" }, "invalid_path");

    const history = await invoke<Array<{ id: number; action: string }>>("file_history", {
      path: "Coverage renamed.md",
    });
    expect(history.some((item) => item.action === "renamed")).toBe(true);
    expect(await invoke<string>("version_content", { id: history[0].id })).toBeTypeOf("string");
    await invoke("restore_version", { path: "Coverage renamed.md", id: history[0].id, expectedHash: null });
    expect(await invoke<Array<unknown>>("tags")).toEqual(expect.any(Array));
    // Like the core: front-matter aliases (none in the sample vault), each with the note it names.
    expect(await invoke<Array<unknown>>("aliases")).toEqual([]);
    await invoke("create_file", {
      path: "Coverage aliases.md",
      content: '---\naliases: [Cover, "#c"]\n---\n',
      root: "/mock/vault",
    });
    expect(await invoke<Array<unknown>>("aliases")).toEqual([
      ["Cover", "Coverage aliases.md"],
      ["#c", "Coverage aliases.md"],
    ]);
    expect(await invoke<string>("absolute_path", { path: "Coverage renamed.md" })).toContain("Coverage renamed.md");
    await rejects("print_window", {}, "invalid");
    await rejects("open_in_default_app", { path: "Coverage renamed.md" }, "invalid");
    await rejects("html_preview_document", { html: "<p>x</p>" }, "invalid");
    await rejects("outline", { path: "Coverage renamed.md" }, "invalid");
    await rejects("fix_links", { id: 999 }, "invalid");
    expect(await invoke<Array<unknown>>("unfinished_renames")).toEqual([]);
  });

  it("covers query operators, task mutations, daily formats and preferences", async () => {
    await invoke("create_file", {
      path: "Coverage tasks.md",
      content:
        "---\ntags: [coverage, nested/tag]\npriority: high\n---\n# Tasks\n- [ ] Open task 📅 2026-10-20\n  - [x] Child task\n- [>] Moved task\n- [-] Cancelled task\n",
      root: "/mock/vault",
    });
    for (const query of [
      "tag:coverage show:priority sort:-title limit:2",
      "-tag:missing folder:Coverage",
      "priority=high",
      "priority!=low",
      "priority>good",
      "priority<z",
      "priority~ig",
      "task:all sort:path",
      "task:open Open",
    ]) {
      expect((await invoke<{ rows: unknown[] }>("query_notes", { query })).rows).toEqual(expect.any(Array));
    }

    const overdue = await invoke<{ rows: { task: { text: string } }[] }>("query_notes", {
      query: "task:open due<today",
    });
    expect(overdue.rows.some((row) => row.task.text.startsWith("Overdue review"))).toBe(true);
    expect(overdue.rows.some((row) => row.task.text.startsWith("Ship the calendar"))).toBe(false);

    await rejects("set_task", { path: "missing.md", line: 1, text: "x", done: true }, "not_found");
    await rejects("set_task", { path: "Coverage tasks.md", line: 1, text: "wrong", done: true }, "conflict");
    await invoke("set_task", { path: "Coverage tasks.md", line: 6, text: "Open task 📅 2026-10-20", done: true });
    await invoke("set_task", { path: "Coverage tasks.md", line: 6, text: "Open task 📅 2026-10-20", done: false });
    await rejects(
      "set_task_workflow",
      { path: "Coverage tasks.md", line: 6, text: "Open task 📅 2026-10-20", expectedState: "new", next: "wat" },
      "invalid",
    );
    await invoke("set_task_workflow", {
      path: "Coverage tasks.md",
      line: 6,
      text: "Open task 📅 2026-10-20",
      expectedState: "new",
      next: "in-progress",
    });
    await rejects(
      "set_task_workflow",
      { path: "Coverage tasks.md", line: 6, text: "Open task 📅 2026-10-20", expectedState: "new", next: "done" },
      "conflict",
    );

    expect(
      (
        await invoke<{ days: unknown[]; overdue: unknown[] }>("days", {
          from: "2026-10-19",
          to: "2026-10-21",
          today: "2026-10-28",
        })
      ).days,
    ).toHaveLength(3);
    expect(await invoke("carry_over", { day: "2026-10-20", path: null, newNote: null })).toMatchObject({
      to: "Daily/2026-10-20.md",
    });
    expect(await invoke("carry_over", { day: "2026-10-20", path: "Daily/today.md", newNote: null })).toMatchObject({
      to: "Daily/today.md",
    });

    await invoke("set_vault_preferences", {
      patch: { daily_format: "DD-MM-YYYY", folder_colors: { Coverage: "blue" } },
      root: "/mock/vault",
    });
    expect(await invoke<Record<string, unknown>>("vault_preferences")).toMatchObject({ daily_format: "DD-MM-YYYY" });
    await rejects("set_vault_preferences", { patch: {}, generation: "999" }, "stale_session");
    await invoke("create_file", { path: "Coverage/28-10-2026.md", content: "# Daily", root: "/mock/vault" });
    // A second note for the date no longer blocks the day (core picks the daily folder's note).
    expect(await invoke("days", { from: "2026-10-28", to: "2026-10-28", today: "2026-10-28" })).toMatchObject({
      days: [{ date: "2026-10-28" }],
    });
    await invoke("delete_path", { path: "Coverage/28-10-2026.md" });
    await invoke("set_vault_preferences", {
      patch: { daily_format: "YYYYMMDD" },
      root: "/mock/vault",
    });
    await invoke("create_file", { path: "Coverage/20261029.md", content: "# Daily", root: "/mock/vault" });
    await invoke("days", { from: "2026-10-29", to: "2026-10-29", today: "2026-10-29" });
  });

  it("validates and renders template configurations", async () => {
    await rejects("set_template_config", { config: { version: 2, folder: "", rules: [] } }, "invalid");
    await rejects(
      "set_template_config",
      {
        config: {
          version: 1,
          folder: "Templates",
          rules: [
            { folder: "A", template: null },
            { folder: "a", template: null },
          ],
        },
      },
      "invalid",
    );
    await rejects(
      "set_template_config",
      { config: { version: 1, folder: "Templates", rules: [{ folder: "A", template: "Outside.txt" }] } },
      "invalid",
    );
    await invoke("create_file", {
      path: "Templates/Coverage.md",
      content: "# {{title}}\n{{date}} {{time}} {{weekday}}",
      root: "/mock/vault",
    });
    await invoke("set_template_config", {
      config: {
        version: 1,
        folder: "Templates",
        rules: [{ folder: "Projects", template: "Templates/Coverage.md" }],
      },
    });
    expect((await invoke<{ templates: unknown[] }>("list_templates", { path: null })).templates.length).toBeGreaterThan(
      0,
    );
    expect(await invoke("list_templates", { path: "Projects/Test.md" })).toMatchObject({
      default: { template: "Templates/Coverage.md", rule_folder: "Projects" },
    });
    await rejects(
      "render_template",
      { request: { path: "bad.txt", blank: true, template: null, timestamp: null, expected_template_hash: null } },
      "invalid_path",
    );
    await rejects(
      "render_template",
      {
        request: {
          path: "Projects/Bad.md",
          blank: true,
          template: "Templates/Coverage.md",
          timestamp: null,
          expected_template_hash: null,
        },
      },
      "invalid",
    );
    await rejects(
      "render_template",
      {
        request: {
          path: "Projects/Bad.md",
          blank: false,
          template: "Outside.md",
          timestamp: null,
          expected_template_hash: null,
        },
      },
      "invalid",
    );
    const preview = await invoke<TemplatePreview>("render_template", {
      request: {
        path: "Projects/Coverage note.md",
        blank: false,
        template: null,
        timestamp: "2026-10-28T10:30:00.000Z",
        expected_template_hash: null,
      },
    });
    expect(preview.content).toContain("Coverage note");
    await rejects(
      "render_template",
      {
        request: {
          path: "Projects/Stale.md",
          blank: false,
          template: "Templates/Coverage.md",
          timestamp: null,
          expected_template_hash: "stale",
        },
      },
      "conflict",
    );
    await invoke("create_note", {
      request: {
        path: "Projects/Coverage note.md",
        blank: false,
        template: null,
        timestamp: "2026-10-28T10:30:00.000Z",
        expected_template_hash: preview.template_hash,
      },
    });
    await rejects(
      "create_note",
      {
        request: {
          path: "Projects/Coverage note.md",
          blank: true,
          template: null,
          timestamp: null,
          expected_template_hash: null,
        },
      },
      "already_exists",
    );
    expect(await invoke<Array<[string, string]>>("template_starters")).toHaveLength(5);
  });
});

describe("browser mock search inside PDFs and similar notes", () => {
  it("finds PDF text with its page, quotes of PDF pages, and ranks related notes", async () => {
    await invoke("open_vault", { path: "/mock/vault" });
    type Hit = { path: string; page: number | null; pdf: string | null };
    const pdf = (await invoke<Hit[]>("search", { query: "second page", limit: 20 })).find(
      (h) => h.path === "Docs/sample.pdf",
    );
    expect(pdf?.page).toBe(2);
    // The PDF's bytes are never matched, only its text layer.
    expect(await invoke<Hit[]>("search", { query: "JVBERi0", limit: 20 })).toEqual([]);
    await invoke("create_file", {
      path: "Docs/sample highlights.md",
      content: "# Highlights\n\n> Second page\n[[sample.pdf#page=2|p. 2]]\n\nSecond thoughts\n",
      root: "/mock/vault",
    });
    const quote = (await invoke<Hit[]>("search", { query: "second page", limit: 20 })).find(
      (h) => h.path === "Docs/sample highlights.md",
    );
    expect(quote).toMatchObject({ pdf: "Docs/sample.pdf", page: 2 });
    const plain = (await invoke<Hit[]>("search", { query: "thoughts", limit: 20 })).find(
      (h) => h.path === "Docs/sample highlights.md",
    );
    expect(plain).toMatchObject({ path: "Docs/sample highlights.md", pdf: null, page: null });

    await invoke("create_file", { path: "Sim/A.md", content: "#zebra\nStripes and [[B]]", root: "/mock/vault" });
    await invoke("create_file", { path: "Sim/B.md", content: "Plain text", root: "/mock/vault" });
    await invoke("create_file", { path: "Other/C.md", content: "#zebra\nAnimals", root: "/mock/vault" });
    type Similar = { path: string; linked: boolean; reasons: string[]; excerpt: string };
    const similar = await invoke<Similar[]>("similar_notes", { path: "Sim/A.md", limit: 5 });
    expect(similar.find((s) => s.path === "Sim/B.md")).toMatchObject({ linked: true });
    expect(similar.find((s) => s.path === "Other/C.md")).toMatchObject({
      reasons: ["tags: #zebra"],
      excerpt: "Animals",
    });
    await rejects("similar_notes", { path: "Nope.md", limit: 5 }, "not_found");
  });
});

describe("browser mock planner behavior", () => {
  const makeEpic = (title: string) =>
    invoke<PlannerEpic>("planner_create_epic", { input: { title, description: "", color: "#123456" } });
  const makeTask = (title: string, epic_id: string | null = null, parent_id: string | null = null) =>
    invoke<PlannerTask>("planner_create_task", {
      input: {
        epic_id,
        parent_id,
        title,
        description: "",
        status: "new",
        due_date: "2026-11-02",
        estimate_minutes: 45,
      },
    });
  const eventInput = (title: string, recurrence_rule: string | null = null) => ({
    title,
    description: "Description",
    location: "Room",
    meeting_url: null,
    participants: ["one@example.test"],
    epic_id: null,
    color: null,
    all_day: true,
    start_value: "2026-11-01",
    end_value: "2026-11-02",
    timezone: "UTC",
    recurrence_rule,
  });

  it("covers epic and task validation, hierarchy, lifecycle and filters", async () => {
    await rejects("planner_create_epic", { input: { title: " ", description: "", color: "#000" } }, "invalid");
    const epic = await makeEpic(" Coverage epic ");
    await rejects("planner_update_epic", { id: "missing", input: { expected_revision: 1 } }, "not_found");
    await rejects(
      "planner_update_epic",
      { id: epic.id, input: { expected_revision: epic.revision, title: " " } },
      "invalid",
    );
    const updatedEpic = await invoke<PlannerEpic>("planner_update_epic", {
      id: epic.id,
      input: {
        expected_revision: epic.revision,
        title: "Updated epic",
        description: "Full",
        color: "#abcdef",
        position: 42,
      },
    });
    await rejects("planner_trash_epic", { id: updatedEpic.id, expectedRevision: updatedEpic.revision }, "invalid");

    await rejects(
      "planner_create_task",
      {
        input: {
          epic_id: null,
          parent_id: null,
          title: " ",
          description: "",
          status: "new",
          due_date: null,
          estimate_minutes: null,
        },
      },
      "invalid",
    );
    await rejects(
      "planner_create_task",
      {
        input: {
          epic_id: "missing",
          parent_id: null,
          title: "x",
          description: "",
          status: "new",
          due_date: null,
          estimate_minutes: null,
        },
      },
      "not_found",
    );
    const parent = await makeTask("Parent", epic.id);
    await rejects(
      "planner_create_task",
      {
        input: {
          epic_id: epic.id,
          parent_id: "missing",
          title: "x",
          description: "",
          status: "new",
          due_date: null,
          estimate_minutes: null,
        },
      },
      "not_found",
    );
    await rejects(
      "planner_create_task",
      {
        input: {
          epic_id: null,
          parent_id: parent.id,
          title: "x",
          description: "",
          status: "new",
          due_date: null,
          estimate_minutes: null,
        },
      },
      "invalid",
    );
    const child = await makeTask("Child", epic.id, parent.id);
    const grandchild = await makeTask("Grandchild", epic.id, child.id);
    await rejects(
      "planner_move_task",
      {
        id: parent.id,
        input: {
          expected_revision: parent.revision,
          epic_id: epic.id,
          parent_id: grandchild.id,
          status: "new",
          position: 1,
        },
      },
      "invalid",
    );
    await rejects(
      "planner_move_task",
      {
        id: parent.id,
        input: { expected_revision: parent.revision, epic_id: epic.id, parent_id: null, status: "done", position: 1 },
      },
      "invalid",
    );
    await rejects(
      "planner_complete_task",
      { id: parent.id, expectedRevision: parent.revision, allowIncompleteSubtasks: false, futureSessions: "keep" },
      "invalid",
    );

    const edited = await invoke<PlannerTask>("planner_update_task", {
      id: child.id,
      input: {
        expected_revision: child.revision,
        title: "Edited child",
        description: "detail",
        due_date: "2026-12-01",
        clear_due_date: false,
        estimate_minutes: 90,
        clear_estimate: false,
      },
    });
    const cleared = await invoke<PlannerTask>("planner_update_task", {
      id: child.id,
      input: { expected_revision: edited.revision, clear_due_date: true, clear_estimate: true },
    });
    expect(cleared).toMatchObject({ due_date: null, estimate_minutes: null });
    const done = await invoke<PlannerTask>("planner_complete_task", {
      id: parent.id,
      expectedRevision: parent.revision,
      allowIncompleteSubtasks: true,
      futureSessions: "keep",
    });
    const reopened = await invoke<PlannerTask>("planner_reopen_task", {
      id: parent.id,
      expectedRevision: done.revision,
    });
    expect(reopened.status).toBe("new");
    await rejects("planner_trash_task", { id: parent.id, expectedRevision: reopened.revision }, "invalid");
    const archived = await invoke<PlannerTask>("planner_archive_task", {
      id: parent.id,
      expectedRevision: reopened.revision,
    });
    const trashed = await invoke<PlannerTask>("planner_trash_task", {
      id: parent.id,
      expectedRevision: archived.revision,
    });
    const restored = await invoke<PlannerTask>("planner_restore_task", {
      id: parent.id,
      expectedRevision: trashed.revision,
    });
    expect(restored.trashed_at).toBeNull();

    const archivedEpic = await invoke<PlannerEpic>("planner_archive_epic", {
      id: updatedEpic.id,
      expectedRevision: updatedEpic.revision,
    });
    const trashedEpic = await invoke<PlannerEpic>("planner_trash_epic", {
      id: updatedEpic.id,
      expectedRevision: archivedEpic.revision,
    });
    await invoke("planner_restore_epic", { id: updatedEpic.id, expectedRevision: trashedEpic.revision });
    expect(await invoke<Array<PlannerTask>>("planner_tasks", { includeArchived: true, includeTrashed: true })).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: parent.id })]),
    );
    expect(
      await invoke<Array<PlannerEpic>>("planner_epics", { includeArchived: false, includeTrashed: false }),
    ).toEqual(expect.any(Array));
    expect(await invoke("planner_summary")).toMatchObject({ is_empty: false });
    expect(
      await invoke<Array<unknown>>("planner_activity", { entityKind: "task", entityId: parent.id }),
    ).not.toHaveLength(0);
  });

  it("archiving an epic unblocks tasks elsewhere that wait on its tasks, and announces them", async () => {
    const blocked = (title: string, epic_id: string) =>
      invoke<PlannerTask>("planner_create_task", {
        input: { epic_id, parent_id: null, title, description: "", status: "blocked" },
      });
    const research = await makeEpic("Research archive");
    const build = await makeEpic("Build archive");
    const survey = await makeTask("Survey", research.id);
    const notes = await makeTask("Survey notes", research.id, survey.id);
    const open = await makeTask("Still open", build.id);
    const design = await blocked("Design", build.id);
    const writeUp = await blocked("Write up", build.id);
    const still = await blocked("Still waiting", build.id);
    const inside = await blocked("Inside", research.id);
    for (const [taskId, blockedBy] of [
      [design.id, survey.id],
      [writeUp.id, notes.id],
      [still.id, survey.id],
      [still.id, open.id],
      [inside.id, survey.id],
    ])
      await invoke("planner_add_task_dependency", { taskId, blockedBy });

    const announced: string[][] = [];
    const listener = (event: Event) =>
      announced.push((event as CustomEvent<{ affected_ids: string[] }>).detail.affected_ids);
    window.addEventListener("mock-planner-changed", listener);
    try {
      await invoke("planner_archive_epic", { id: research.id, expectedRevision: research.revision });
    } finally {
      window.removeEventListener("mock-planner-changed", listener);
    }
    expect(announced).toHaveLength(1);
    expect(announced[0][0]).toBe(research.id);
    expect([...announced[0].slice(1)].sort()).toEqual([design.id, writeUp.id].sort());

    const tasks = await invoke<PlannerTask[]>("planner_tasks", { includeArchived: true, includeTrashed: true });
    const status = (id: string) => tasks.find((task) => task.id === id)?.status;
    expect(status(design.id)).toBe("new");
    expect(status(writeUp.id)).toBe("new");
    expect(status(still.id)).toBe("blocked");
    expect(status(inside.id)).toBe("blocked");
    const history = await invoke<Array<{ action: string; summary: string }>>("planner_activity", {
      entityKind: "task",
      entityId: design.id,
    });
    expect(history.at(-1)).toMatchObject({
      action: "unblocked",
      summary: 'Moved task "Design" from Blocked to New: epic "Research archive" was archived',
    });
  });

  it("validates work sessions and covers scheduled, cancelled and all-day workload", async () => {
    const task = await makeTask("Session task");
    await rejects(
      "planner_create_work_session",
      {
        input: {
          task_id: "missing",
          all_day: false,
          start_value: "2026-11-01T10:00:00Z",
          end_value: "2026-11-01T11:00:00Z",
          timezone: "UTC",
        },
      },
      "not_found",
    );
    await rejects(
      "planner_create_work_session",
      {
        input: {
          task_id: task.id,
          all_day: false,
          start_value: "2026-11-01T11:00:00Z",
          end_value: "2026-11-01T10:00:00Z",
          timezone: "UTC",
        },
      },
      "invalid",
    );
    await rejects(
      "planner_create_work_session",
      {
        input: { task_id: task.id, all_day: true, start_value: "2026-11-02", end_value: "2026-11-01", timezone: "UTC" },
      },
      "invalid",
    );
    const session = await invoke<PlannerWorkSession>("planner_create_work_session", {
      input: {
        task_id: task.id,
        all_day: false,
        start_value: "2026-11-01T10:00:00.000Z",
        end_value: "2026-11-01T11:30:00.000Z",
        timezone: "UTC",
      },
    });
    await invoke("planner_create_work_session", {
      input: { task_id: task.id, all_day: true, start_value: "2026-11-02", end_value: "2026-11-03", timezone: "UTC" },
    });
    await rejects(
      "planner_update_work_session",
      {
        id: session.id,
        input: {
          expected_revision: 99,
          all_day: false,
          start_value: session.start_value,
          end_value: session.end_value,
          timezone: "UTC",
        },
      },
      "conflict",
    );
    const moved = await invoke<PlannerWorkSession>("planner_update_work_session", {
      id: session.id,
      input: {
        expected_revision: session.revision,
        all_day: false,
        start_value: "2026-11-01T12:00:00.000Z",
        end_value: "2026-11-01T13:00:00.000Z",
        timezone: "UTC",
      },
    });
    const cancelled = await invoke<PlannerWorkSession>("planner_cancel_work_session", {
      id: session.id,
      expectedRevision: moved.revision,
    });
    await rejects(
      "planner_update_work_session",
      {
        id: session.id,
        input: {
          expected_revision: cancelled.revision,
          all_day: false,
          start_value: session.start_value,
          end_value: session.end_value,
          timezone: "UTC",
        },
      },
      "invalid",
    );
    expect(
      await invoke<Array<PlannerWorkSession>>("planner_work_sessions", { taskId: task.id, includeCancelled: false }),
    ).toHaveLength(1);
    expect(
      await invoke<Array<PlannerWorkSession>>("planner_work_sessions", { taskId: null, includeCancelled: true }),
    ).toEqual(expect.arrayContaining([expect.objectContaining({ id: session.id, state: "cancelled" })]));
    const range = await invoke<{ workload: Array<{ minutes: number }> }>("planner_calendar_range", {
      from: "2026-11-01",
      to: "2026-11-03",
    });
    expect(range.workload.some((day) => day.minutes > 0)).toBe(true);
  });

  it("shows a moved occurrence on its new day under the original occurrence key", async () => {
    const series = await invoke<PlannerEvent>("planner_create_event", {
      input: eventInput("Moved weekly", "FREQ=WEEKLY;UNTIL=20261130"),
    });
    const revision = async () =>
      (await invoke<Array<PlannerEvent>>("planner_events", { includeArchived: true, includeTrashed: true })).find(
        (event) => event.id === series.id,
      )!.revision;
    const occurrences = async (from: string, to: string) =>
      (
        await invoke<{
          events: Array<{
            event_id: string;
            series_id: string;
            occurrence_key: string;
            start_value: string;
            recurring: boolean;
          }>;
        }>("planner_calendar_range", { from, to })
      ).events.filter((item) => item.series_id === series.id);

    const moved = await invoke<PlannerEvent>("planner_replace_event_occurrence", {
      seriesId: series.id,
      expectedRevision: series.revision,
      occurrenceKey: "2026-11-08",
      input: { ...eventInput("Moved weekly"), start_value: "2026-11-11", end_value: "2026-11-12" },
    });
    expect(await occurrences("2026-11-07", "2026-11-09")).toEqual([]);
    // The original day is outside this range, and the replacement still keeps its key.
    expect(await occurrences("2026-11-10", "2026-11-12")).toEqual([
      expect.objectContaining({
        event_id: moved.id,
        occurrence_key: "2026-11-08",
        start_value: "2026-11-11",
        recurring: true,
      }),
    ]);

    // Moving it again through the key it is shown with replaces the same slot.
    const [shown] = await occurrences("2026-11-10", "2026-11-12");
    const movedAgain = await invoke<PlannerEvent>("planner_replace_event_occurrence", {
      seriesId: series.id,
      expectedRevision: await revision(),
      occurrenceKey: shown.occurrence_key,
      input: { ...eventInput("Moved weekly"), start_value: "2026-11-13", end_value: "2026-11-14" },
    });
    expect(await occurrences("2026-11-10", "2026-11-14")).toEqual([
      expect.objectContaining({ event_id: movedAgain.id, occurrence_key: "2026-11-08", start_value: "2026-11-13" }),
    ]);

    // Cancelling it through that key removes it, and leaves the rest of the series.
    await invoke("planner_cancel_event_occurrence", {
      seriesId: series.id,
      expectedRevision: await revision(),
      occurrenceKey: "2026-11-08",
    });
    expect((await occurrences("2026-11-01", "2026-11-30")).map((item) => item.occurrence_key)).toEqual([
      "2026-11-01",
      "2026-11-15",
      "2026-11-22",
      "2026-11-29",
    ]);
  });

  it("expands recurring events, exceptions, lifecycle, imports and exports", async () => {
    await rejects("planner_create_event", { input: eventInput(" ") }, "invalid");
    const daily = await invoke<PlannerEvent>("planner_create_event", {
      input: eventInput("Daily", "FREQ=DAILY;INTERVAL=2;UNTIL=20261107"),
    });
    await invoke("planner_create_event", { input: eventInput("Weekly", "FREQ=WEEKLY;BYDAY=MO,WE;UNTIL=20261120") });
    await invoke("planner_create_event", { input: eventInput("Monthly", "FREQ=MONTHLY;INTERVAL=1;UNTIL=20270110") });
    await invoke("planner_create_event", { input: eventInput("Unknown", "FREQ=YEARLY;UNTIL=20261103") });
    expect(
      (await invoke<{ events: unknown[] }>("planner_calendar_range", { from: "2026-11-01", to: "2026-11-10" })).events
        .length,
    ).toBeGreaterThan(1);
    const replacement = await invoke<PlannerEvent>("planner_replace_event_occurrence", {
      seriesId: daily.id,
      expectedRevision: daily.revision,
      occurrenceKey: "2026-11-03",
      input: { ...eventInput("Replacement"), start_value: "2026-11-03", end_value: "2026-11-04" },
    });
    const afterReplace = (
      await invoke<Array<PlannerEvent>>("planner_events", {
        includeArchived: true,
        includeTrashed: true,
      })
    ).find((event) => event.id === daily.id)!;
    await invoke("planner_cancel_event_occurrence", {
      seriesId: daily.id,
      expectedRevision: afterReplace.revision,
      occurrenceKey: "2026-11-05",
    });
    expect(replacement.series_id).toBe(daily.id);

    const current = (
      await invoke<Array<PlannerEvent>>("planner_events", { includeArchived: true, includeTrashed: true })
    ).find((event) => event.id === daily.id)!;
    await rejects(
      "planner_update_event",
      { id: daily.id, input: { ...eventInput(" "), expected_revision: current.revision } },
      "invalid",
    );
    const updated = await invoke<PlannerEvent>("planner_update_event", {
      id: daily.id,
      input: { ...eventInput("Updated daily"), expected_revision: current.revision },
    });
    await rejects("planner_trash_event", { id: daily.id, expectedRevision: updated.revision }, "invalid");
    const archived = await invoke<PlannerEvent>("planner_archive_event", {
      id: daily.id,
      expectedRevision: updated.revision,
    });
    const trashed = await invoke<PlannerEvent>("planner_trash_event", {
      id: daily.id,
      expectedRevision: archived.revision,
    });
    await invoke("planner_restore_event", { id: daily.id, expectedRevision: trashed.revision });

    for (const [content, code] of [
      ["no calendar", "invalid"],
      ["BEGIN:VCALENDAR\nBEGIN:VEVENT\nUID:x\nEND:VEVENT\nEND:VCALENDAR", "invalid"],
    ])
      await rejects("planner_ical_preview", { sourceKind: "coverage", content, fallbackTimezone: "UTC" }, code);
    expect(
      (
        await invoke<IcalImportPreview>("planner_ical_preview", {
          sourceKind: "empty",
          content: "BEGIN:VCALENDAR\nEND:VCALENDAR",
          fallbackTimezone: "UTC",
        })
      ).candidates,
    ).toEqual([]);
    const partial = await invoke<IcalImportPreview>("planner_ical_preview", {
      sourceKind: "partial",
      fallbackTimezone: "UTC",
      content:
        "BEGIN:VCALENDAR\nBEGIN:VEVENT\nUID:broken\nDTSTART:invalid\nEND:VEVENT\nBEGIN:VEVENT\nUID:valid\nDTSTART:20261105T090000Z\nBEGIN:VALARM\nSUMMARY:Alarm\nEND:VALARM\nSUMMARY:Meeting\nEND:VEVENT\nEND:VCALENDAR",
    });
    expect(partial.candidates).toHaveLength(1);
    expect(partial.candidates[0].title).toBe("Meeting");
    expect(partial.warnings).toHaveLength(1);
    const ical =
      "BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:timed\r\nDTSTART:20261101T100000Z\r\nSUMMARY:Timed\r\nDESCRIPTION:Description\r\nLOCATION:Room\r\nURL:https://example.test\r\nRRULE:FREQ=DAILY;COUNT=2\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n";
    const preview = await invoke<IcalImportPreview>("planner_ical_preview", {
      sourceKind: "coverage",
      content: ical,
      fallbackTimezone: "UTC",
    });
    await rejects("planner_ical_import", { preview, selectedKeys: ["unknown"], allowDuplicates: false }, "invalid");
    await invoke("planner_ical_import", { preview, selectedKeys: [preview.candidates[0].key], allowDuplicates: false });
    const duplicate = await invoke<IcalImportPreview>("planner_ical_preview", {
      sourceKind: "coverage",
      content: ical,
      fallbackTimezone: "UTC",
    });
    expect(duplicate.duplicates).toBe(1);
    await invoke("planner_ical_import", {
      preview: duplicate,
      selectedKeys: [duplicate.candidates[0].key],
      allowDuplicates: false,
    });
    await invoke("planner_ical_import", {
      preview: duplicate,
      selectedKeys: [duplicate.candidates[0].key],
      allowDuplicates: true,
    });
    expect(await invoke<string>("planner_ical_export")).toContain("BEGIN:VCALENDAR");
    expect(await invoke<string>("planner_ical_export_file", { path: "/tmp/out.ics" })).toBe("/tmp/out.ics");
    expect(await invoke<string>("planner_export", { format: "json" })).toContain("format_version");
    expect(await invoke<string>("planner_export", { format: "csv" })).toContain("entity_type");
    await rejects("planner_export", { format: "xml" }, "invalid");
    expect(await invoke<string>("planner_export_file", { format: "json", path: "/tmp/out.json" })).toBe(
      "/tmp/out.json",
    );
    expect(await invoke<string>("planner_restore_backup", { path: "/tmp/backup" })).toContain("planner.sqlite3");
  });

  it("backs up plain or encrypted with the core's refusals, and keeps no passphrase", async () => {
    type Made = { path: string; encrypted: boolean; files: number; private_state: boolean; warnings: string[] };
    const passphrase = "correct horse battery staple";
    type Chosen = { token: string; path: string };
    // The save dialog, answered with `name`; an encrypted bundle's name ends in the extension.
    const choose = (name: string) =>
      invoke<Chosen>("backup_choose_destination", { name, encrypted: name.endsWith(".age") });
    const create = async (name: string, secret: string | null, includePrivateState = false) =>
      invoke<Made>("backup_create", { token: (await choose(name)).token, includePrivateState, passphrase: secret });
    const refused = async (name: string, secret: string | null, message: string) =>
      expect(create(name, secret)).rejects.toMatchObject({
        code: "invalid",
        message: expect.stringContaining(message),
      });

    const plain = await create("Plain", null, true);
    expect(plain).toMatchObject({ path: "/Backups/Plain", encrypted: false, private_state: true });
    expect(plain.warnings[0]).toMatch(/^Unencrypted/);
    const sealed = await create("Vault.mosaic-backup.age", passphrase);
    expect(sealed).toMatchObject({ path: "/Backups/Vault.mosaic-backup.age", encrypted: true, private_state: false });
    expect(sealed.warnings.join(" ")).not.toContain("Unencrypted");

    await refused("Plain", null, "already exists");
    await refused("Vault.mosaic-backup.age", passphrase, "already exists");
    await refused("Short.mosaic-backup.age", "elevenchars", "at least 12 characters");
    // Counted in characters, as the core does.
    await refused("Short.mosaic-backup.age", "ééééééééééé", "at least 12 characters");
    // A passphrase for a place that was chosen as a folder.
    await refused("Folder", passphrase, ".mosaic-backup.age");
    await rejects(
      "backup_create",
      { token: (await choose("Stale")).token, passphrase: null, generation: "999" },
      "stale_session",
    );
    // Nothing the mock keeps or returned holds the passphrase.
    expect(JSON.stringify([plain, sealed, [...M.backups]])).not.toContain(passphrase);
  });

  it("never backs one vault up to the place chosen while another was open", async () => {
    type Chosen = { token: string; path: string };
    const choose = () => invoke<Chosen>("backup_choose_destination", { name: "Work", encrypted: false });
    const create = (token: string, generation?: string) =>
      invoke<{ path: string }>("backup_create", { token, includePrivateState: false, passphrase: null, generation });
    const refused = (attempt: Promise<unknown>) =>
      expect(attempt).rejects.toMatchObject({ code: "invalid", message: expect.stringContaining("save dialog") });
    const before = [...M.backups.keys()];

    // The dialog is answered, then another vault is opened before the backup is asked for.
    const chosen = await choose();
    const then = String(M.mockGeneration);
    await mockCommands.openVault("/mock/vault");
    expect(String(M.mockGeneration)).not.toBe(then);
    expect(M.backupDestination).toBeNull();
    await refused(create(chosen.token));

    // A token that outlived the switch (the dialog was still open as the vault changed) is for the
    // vault it was shown for, and is spent by the attempt.
    const late = await choose();
    M.mockGeneration++;
    await refused(create(late.token));
    M.mockGeneration--;
    await refused(create(late.token));
    // A page that still speaks for the vault before is told so, and its token is spent too.
    const stale = await choose();
    await expect(create(stale.token, then)).rejects.toMatchObject({ code: "stale_session" });
    await refused(create(stale.token));
    expect([...M.backups.keys()]).toEqual(before);

    // The same vault from dialog to backup: made.
    const kept = await choose();
    expect((await create(kept.token)).path).toBe("/Backups/Work");
  });

  it("backs up only where its save dialog was answered, once per answer", async () => {
    type Chosen = { token: string; path: string };
    const choose = (name: string, encrypted = false) =>
      invoke<Chosen>("backup_choose_destination", { name, encrypted });
    const create = (token: string) =>
      invoke<{ path: string }>("backup_create", { token, includePrivateState: false, passphrase: null });
    const refused = (token: string) =>
      expect(create(token)).rejects.toMatchObject({ code: "invalid", message: expect.stringContaining("save dialog") });

    // A path is not a token, in the vault or out of it, and neither is a guess.
    const before = [...M.backups.keys()];
    for (const token of ["/Backups/Anywhere", "/mock/vault/Inside", "relative", "", "backup-destination-1"])
      await refused(token);
    expect([...M.backups.keys()]).toEqual(before);

    const first = await choose("First");
    expect(first.path).toBe("/Backups/First");
    // A wrong token leaves the right one usable; the right one works once.
    await refused(first.path);
    expect((await create(first.token)).path).toBe("/Backups/First");
    await refused(first.token);

    // Choosing again forgets the answer before.
    const old = await choose("Old");
    const next = await choose("New");
    await refused(old.token);
    expect((await create(next.token)).path).toBe("/Backups/New");
    expect([...M.backups.keys()]).toEqual([...before, "/Backups/First", "/Backups/New"]);

    // The dialog opens with one file name, whatever was suggested (`suggested` in backup.rs).
    for (const [name, encrypted, path] of [
      ["../../Library/LaunchAgents/x", false, "/Backups/-..-Library-LaunchAgents-x"],
      ["/etc/passwd", true, "/Backups/-etc-passwd.mosaic-backup.age"],
      ["C:\\Users\\x", false, "/Backups/C--Users-x"],
      [".hidden", false, "/Backups/hidden"],
      ["a\nb\u0000c", false, "/Backups/a b c"],
      ["Vault", true, "/Backups/Vault.mosaic-backup.age"],
      ["Vault.mosaic-backup.age", true, "/Backups/Vault.mosaic-backup.age"],
      ["Vault.mosaic-backup.age", false, "/Backups/Vault"],
      ["...", false, "/Backups/Mosaic backup"],
      ["", true, "/Backups/Mosaic backup.mosaic-backup.age"],
    ] as const)
      expect((await choose(name, encrypted)).path, name).toBe(path);
    expect([...(await choose("é".repeat(500), true)).path].length).toBe("/Backups/".length + 120 + 18);
  });
});

describe("browser mock integrations", () => {
  it("manages subscriptions, agents, automation settings and streamed chat", async () => {
    await rejects(
      "add_calendar_subscription",
      { name: "", url: "ftp://invalid", color: "#000", refreshMinutes: 30 },
      "invalid",
    );
    const added = await invoke<{ id: string }>("add_calendar_subscription", {
      name: " Coverage ",
      url: "webcal://example.test/calendar.ics",
      color: "#123456",
      refreshMinutes: 15,
    });
    await rejects(
      "update_calendar_subscription",
      { id: "missing", name: "x", color: "#000", visible: true, refreshMinutes: 10 },
      "not_found",
    );
    await invoke("update_calendar_subscription", {
      id: added.id,
      name: "Updated",
      color: "#abcdef",
      visible: false,
      refreshMinutes: 60,
    });
    expect(await invoke("refresh_calendar_subscriptions", { force: true })).toEqual(expect.any(Array));
    expect(
      await invoke("calendar_overlay_range", { from: "2026-11-01", to: "2026-11-02", timezone: "UTC" }),
    ).toMatchObject({
      subscriptions: expect.any(Array),
    });
    await invoke("remove_calendar_subscription", { id: added.id });
    await rejects("remove_calendar_subscription", { id: added.id }, "not_found");

    const agents = await invoke<Array<{ name: string }>>("agents");
    expect(agents.length).toBeGreaterThan(0);
    expect(await invoke("mirror_agents")).toEqual({ written: [], removed: [], skipped: [] });
    // Workflow commands carry the activation they are meant for.
    const generation = (await mockCommands.currentVault())?.session?.generation ?? "";
    await rejects("tessera_run", { name: "missing", generation }, "not_found");
    await rejects("tessera_test_event", { name: "missing", path: "x.md", generation }, "not_found");
    await invoke("tessera_run", { name: agents[0].name, generation });
    await invoke("tessera_test_event", { name: agents[0].name, path: "Welcome.md", generation });
    await invoke("tessera_pause_all", { paused: true, generation });
    await invoke("tessera_pause_agent", { name: agents[0].name, paused: true, generation });
    await invoke("tessera_pause_agent", { name: agents[0].name, paused: false, generation });
    await invoke("tessera_set_max_chain_depth", { depth: 7, generation });
    expect(await invoke("tessera_status", { generation })).toMatchObject({ paused: true, max_chain_depth: 7 });

    vi.useFakeTimers();
    expect(await invoke("chat_check")).toMatchObject({ version: "mock" });
    const run = await invoke<number>("chat_send", {
      message: "hello",
      session: null,
      context: [],
      active: null,
      agent: agents[0].name,
      selectionPath: "Welcome.md",
      selectionText: "selected",
      model: "mock-model",
    });
    await invoke("chat_send", {
      message: "plain",
      session: "mock-session",
      context: ["Welcome.md"],
      active: "Welcome.md",
      agent: null,
      selectionPath: null,
      selectionText: null,
      model: null,
    });
    vi.runAllTimers();
    await invoke("chat_stop", { run });
  });

  it("runs workflows on an item: waiting, cancelling, refusals and the end of a run", async () => {
    const generation = (await mockCommands.currentVault())?.session?.generation ?? "";
    await mockCommands.createFile("Agents/Extract.md", "---\nrun-on: [note, selection, task]\n---\nGo.", "");
    await mockCommands.createFile("Agents/Notes only.md", "---\nrun-on: note\n---\nGo.", "");
    for (const path of ["On/A.md", "On/B.md", "On/C.md", "Secret/Plan.md"])
      await mockCommands.createFile(path, "# Note", "");
    const note = (path: string) => ({ kind: "note", path }) as const;
    const on = (subject: Parameters<typeof mockCommands.tesseraRunOn>[1], reply: string | null = null) =>
      mockCommands.tesseraRunOn("extract", subject, reply, generation);
    const run = async (id: number) => (await mockCommands.tesseraStatus(generation)).runs.find((r) => r.id === id)!;
    const refused = (attempt: Promise<unknown>, message: string) =>
      expect(attempt).rejects.toMatchObject({
        code: message === "The vault changed. Try again." ? "stale_session" : "invalid",
        message,
      });

    const first = await on(note("On/A.md"), "French");
    expect(first.waiting).toBe(false);
    const started = await run(first.id);
    expect(started).toMatchObject({
      status: "running",
      trigger: "On A",
      reply: "French",
      subject: { kind: "note", path: "On/A.md", task_id: null, title: "A" },
    });
    await refused(mockCommands.tesseraRun("extract", null, generation), "Extract is already running");

    const second = await on({ kind: "selection", path: "On/B.md", text: "some text" });
    const third = await on(note("On/C.md"));
    const fourth = await on(note("On/B.md"));
    expect([second.waiting, third.waiting, fourth.waiting]).toEqual([true, true, true]);
    expect(JSON.stringify(await run(second.id))).not.toContain("some text");
    await refused(on(note("On/C.md")), "This is already waiting.");
    const status = await mockCommands.tesseraStatus(generation);
    expect(status.agents.find((a) => a.name === "extract")).toMatchObject({ running: true, queued: 3 });

    await mockCommands.tesseraCancelWaiting(second.id, generation);
    expect(await run(second.id)).toMatchObject({ status: "cancelled", finished: expect.any(Number) });
    await refused(mockCommands.tesseraCancelWaiting(second.id, generation), "This run has already started.");
    await refused(mockCommands.tesseraCancelWaiting(first.id, generation), "This run has already started.");

    // The next run whose note is still there starts; the one before it is skipped with the reason.
    await mockCommands.deletePath("On/C.md", "");
    finishMockRun(first.id, { proposal_ids: [3, 4] });
    expect(await run(first.id)).toMatchObject({ status: "done", proposals: 2, proposal_ids: [3, 4] });
    expect(started.status).toBe("running");
    expect(await run(third.id)).toMatchObject({ status: "skipped", error: "This note no longer exists." });
    expect(await run(fourth.id)).toMatchObject({ status: "running" });
    finishMockRun(fourth.id, { error: "Stopped" });
    expect(await run(fourth.id)).toMatchObject({ status: "failed", error: "Stopped" });
    expect(() => finishMockRun(fourth.id)).toThrow();

    await mockCommands.setAgentRules([{ path: "secret", access: "hidden" }], "");
    await refused(on(note("Secret/Plan.md")), "This is hidden from AI, so workflows can't use it.");
    await mockCommands.setAgentRules([], "");
    await refused(on(note("On")), "Workflows can only run on notes.");
    await refused(on({ kind: "selection", path: "On/A.md", text: " " }), "Select some text first.");
    await refused(
      on({ kind: "selection", path: "On/A.md", text: "x".repeat(20_001) }),
      "Select at most 20,000 characters, or run the workflow on the whole note.",
    );
    await refused(on({ kind: "task", id: "gone" }), "This task is no longer on the Board.");
    await refused(
      mockCommands.tesseraRunOn("notes-only", { kind: "task", id: "gone" }, null, generation),
      "Notes only isn't set up to run on this",
    );
    await expect(
      mockCommands.tesseraRunOn("extract", note("On/A.md"), null, `${generation}-old`),
    ).rejects.toMatchObject({
      code: "stale_session",
    });
    await expect(mockCommands.tesseraRunOn("missing", note("On/A.md"), null, generation)).rejects.toMatchObject({
      code: "not_found",
    });

    const [task] = await mockCommands.plannerTasks(false, false, "");
    const onTask = await on({ kind: "task", id: task.id });
    expect(await run(onTask.id)).toMatchObject({
      status: "running",
      trigger: `On task ${task.title}`,
      subject: { kind: "task", path: null, task_id: task.id, title: task.title },
    });
    await on({ kind: "task", id: task.id, title: "Old title" });
    await refused(on({ kind: "task", id: task.id }), "This is already waiting.");
  });

  it("skips a waiting run whose workflow no longer runs on that kind of item", async () => {
    const generation = (await mockCommands.currentVault())?.session?.generation ?? "";
    const path = "Agents/Edited.md";
    const { hash } = await mockCommands.createFile(path, "---\nrun-on: [note, selection]\n---\nGo.", "");
    await mockCommands.createFile("Edited/A.md", "# A", "");
    const note = { kind: "note", path: "Edited/A.md" } as const;
    const first = await mockCommands.tesseraRunOn("edited", note, null, generation);
    const second = await mockCommands.tesseraRunOn("edited", note, null, generation);
    expect(second.waiting).toBe(true);
    await mockCommands.writeFile(path, "---\nrun-on: selection\n---\nGo.", hash, "");
    finishMockRun(first.id);
    const { runs } = await mockCommands.tesseraStatus(generation);
    expect(runs.find((r) => r.id === second.id)).toMatchObject({
      status: "skipped",
      error: "Edited isn't set up to run on this",
    });
  });

  it("skips a run waiting on a subtask once its parent task is archived", async () => {
    const generation = (await mockCommands.currentVault())?.session?.generation ?? "";
    await mockCommands.createFile("Agents/Sort.md", "---\nrun-on: task\n---\nGo.", "");
    const fields = { epic_id: null, description: "", status: "new", due_date: null, estimate_minutes: null } as const;
    const parent = await mockCommands.plannerCreateTask({ ...fields, title: "Parent", parent_id: null }, "");
    const child = await mockCommands.plannerCreateTask({ ...fields, title: "Child", parent_id: parent.id }, "");
    const on = (id: string) => mockCommands.tesseraRunOn("sort", { kind: "task", id }, null, generation);
    const first = await on(parent.id);
    const second = await on(child.id);
    expect(second.waiting).toBe(true);
    await mockCommands.plannerArchiveTask(parent.id, parent.revision, "");
    finishMockRun(first.id);
    const { runs } = await mockCommands.tesseraStatus(generation);
    const error = "This task is no longer on the Board.";
    expect(runs.find((r) => r.id === second.id)).toMatchObject({ status: "skipped", error });
    await expect(on(child.id)).rejects.toMatchObject({ code: "invalid", message: error });
  });

  it("refuses changes to a subtask of an archived task until the task is restored, like the core", async () => {
    const fields = { epic_id: null, description: "", status: "new", due_date: null, estimate_minutes: null } as const;
    const parent = await mockCommands.plannerCreateTask({ ...fields, title: "Parent", parent_id: null }, "");
    const child = await mockCommands.plannerCreateTask({ ...fields, title: "Child", parent_id: parent.id }, "");
    const archived = await mockCommands.plannerArchiveTask(parent.id, parent.revision, "");
    const update = () =>
      mockCommands.plannerUpdateTask(
        child.id,
        {
          expected_revision: child.revision,
          title: "Changed",
          description: null,
          due_date: null,
          clear_due_date: false,
          estimate_minutes: null,
          clear_estimate: false,
          recurrence_rule: null,
          clear_recurrence: false,
        },
        "",
      );
    const refused = { code: "invalid", message: expect.stringContaining("restore that task first") };
    await expect(update()).rejects.toMatchObject(refused);
    await expect(mockCommands.plannerReopenTask(child.id, child.revision, "")).rejects.toMatchObject(refused);
    await mockCommands.plannerRestoreTask(parent.id, archived.revision, "");
    await expect(update()).resolves.toMatchObject({ title: "Changed" });
  });

  it("covers proposal decisions, rules, bookmarks, vault creation and updater states", async () => {
    const createdId = mockPropose("Coverage proposal.md", "created", "tester");
    const { content: welcome } = await invoke<{ content: string }>("read_file", { path: "Welcome.md" });
    const editedId = mockPropose("Welcome.md", "edited", "tester");
    const deletedId = mockPropose("Ideas.md", null, "tester");
    expect(await invoke("proposal_content", { id: createdId })).toBe("created");
    await rejects("proposal_content", { id: 99999 }, "not_found");
    expect(await invoke("proposal_base", { id: createdId })).toBeNull();
    expect(await invoke<Array<unknown>>("proposals", { includeDecided: false })).toHaveLength(3);
    await rejects("proposal_base", { id: 99999 }, "not_found");
    await invoke("write_file", { path: "Welcome.md", content: "changed", expectedHash: null, root: "/mock/vault" });
    // Like the core, the base stays the file as the agent saw it, for the review's "changed since" diff.
    expect(await invoke("proposal_base", { id: editedId })).toBe(welcome);
    await rejects("accept_proposal", { id: editedId, force: false, content: null }, "conflict");
    await invoke("accept_proposal", { id: editedId, force: true, content: "override" });
    await invoke("accept_proposal", { id: createdId, force: false, content: "custom" });
    await invoke("accept_proposal", { id: deletedId, force: false, content: null });
    await rejects("accept_proposal", { id: createdId, force: true, content: null }, "invalid");
    await rejects("reject_proposal", { id: 999999, reason: null }, "not_found");
    const rejectedId = mockPropose("Rejected.md", "no", "tester");
    // Like the core, a later change updates the same proposal; a decision on the older version is refused.
    const [{ updated }] = (await invoke<Array<{ id: number; updated: number }>>("proposals", {})).filter(
      (p) => p.id === rejectedId,
    );
    expect(mockPropose("Rejected.md", "still no", "tester")).toBe(rejectedId);
    await rejects("reject_proposal", { id: rejectedId, reason: null, seen: updated }, "conflict");
    await rejects("accept_proposal", { id: rejectedId, force: true, content: null, seen: updated }, "conflict");
    await invoke("reject_proposal", { id: rejectedId, reason: undefined });
    expect(await invoke<Array<unknown>>("proposals", { includeDecided: true })).toHaveLength(4);

    await invoke("set_agent_rules", { rules: [{ path: "Projects", access: "write" }] });
    expect(await invoke("get_agent_rules")).toEqual([{ path: "Projects", access: "write" }]);
    await invoke("set_bookmarks", { paths: ["Welcome.md", "Projects"] });
    expect(await invoke("get_bookmarks")).toEqual(["Welcome.md", "Projects"]);
    expect(await invoke("create_vault", { parent: "/tmp", name: "Coverage" })).toEqual({
      root: "/tmp/Coverage",
      name: "Coverage",
    });
    expect(await invoke("cli_info")).toMatchObject({ installed: false });
    expect(await invoke("install_cli")).toMatchObject({ installed: true });
    expect(await invoke("update_status")).toMatchObject({ running: false });

    vi.useFakeTimers();
    const check = invoke("check_updates");
    await vi.advanceTimersByTimeAsync(600);
    expect(await check).toMatchObject({ update_available: true });
    await invoke("start_update");
    await rejects("start_update", {}, "invalid");
    expect(await invoke("update_status")).toMatchObject({ running: true });
    await invoke("cancel_update");
    await invoke("cancel_update");
  });
});

describe("browser mock planner ordering", () => {
  it("places a task or an epic before another one and renumbers when no gap is left, as the core does", async () => {
    const make = (title: string) =>
      mockCommands.plannerCreateTask(
        {
          epic_id: null,
          parent_id: null,
          title,
          description: "",
          status: "blocked",
          due_date: null,
          estimate_minutes: null,
        },
        "",
      );
    const a = await make("Ordering A"),
      b = await make("Ordering B");
    let c = await make("Ordering C");
    c = await mockCommands.plannerMoveTask(
      c.id,
      {
        expected_revision: c.revision,
        epic_id: null,
        parent_id: null,
        status: "blocked",
        position: a.position + 1,
      },
      "",
    );
    const moved = await mockCommands.plannerMoveTask(
      b.id,
      {
        expected_revision: b.revision,
        epic_id: null,
        parent_id: null,
        status: "blocked",
        position: 0,
        before_id: c.id,
      },
      "",
    );
    const column = (await mockCommands.plannerTasks(false, false, "")).filter((task) =>
      task.title.startsWith("Ordering"),
    );
    expect(column.map((task) => [task.title, task.position])).toEqual([
      ["Ordering A", 1024],
      ["Ordering B", 2048],
      ["Ordering C", 3072],
    ]);
    expect(moved.position).toBe(2048);
    await expect(
      mockCommands.plannerMoveTask(
        a.id,
        {
          expected_revision: a.revision,
          epic_id: null,
          parent_id: null,
          status: "blocked",
          position: 0,
          before_id: "missing",
        },
        "",
      ),
    ).rejects.toMatchObject({ code: "invalid" });

    const first = await mockCommands.plannerCreateEpic({ title: "First", description: "", color: "blue" }, ""),
      second = await mockCommands.plannerCreateEpic({ title: "Second", description: "", color: "blue" }, "");
    await mockCommands.plannerUpdateEpic(second.id, { expected_revision: second.revision, before_id: first.id }, "");
    const epics = await mockCommands.plannerEpics(false, false, "");
    expect(epics.map((epic) => epic.title).slice(-2)).toEqual(["Second", "First"]);
  });
});

describe("browser mock planner vault sessions", () => {
  it("refuses planner calls from an earlier activation after switching A, B and back to A", async () => {
    const first = (await mockCommands.openVault("/a")).session!.generation;
    await mockCommands.openVault("/b");
    const current = (await mockCommands.openVault("/a")).session!.generation;
    const input = {
      epic_id: null,
      parent_id: null,
      title: "Late",
      description: "",
      status: "new" as const,
      due_date: null,
      estimate_minutes: null,
    };
    const before = (await mockCommands.plannerTasks(true, true, current)).length;
    await expect(mockCommands.plannerCreateTask(input, first)).rejects.toMatchObject({ code: "stale_session" });
    await expect(mockCommands.plannerTasks(false, false, first)).rejects.toMatchObject({ code: "stale_session" });
    await expect(invoke("planner_summary", { generation: first })).rejects.toMatchObject({ code: "stale_session" });
    expect(await mockCommands.plannerTasks(true, true, current)).toHaveLength(before);
    // Unlike the app, which refuses it, the mock accepts an empty generation: test fixtures
    // without a session send one (see `checkGeneration`).
    await mockCommands.plannerCreateTask(input, "");
    await mockCommands.plannerCreateTask(input, current);
    expect(await mockCommands.plannerTasks(true, true, current)).toHaveLength(before + 2);
  });
});

describe("planner task spans", () => {
  it("cover each task's planned sessions on the days of their own timezone, like core", async () => {
    const make = (title: string) =>
      invoke<PlannerTask>("planner_create_task", {
        input: {
          epic_id: null,
          parent_id: null,
          title,
          description: "",
          status: "new",
          due_date: null,
          estimate_minutes: null,
        },
      });
    const session = (task_id: string, all_day: boolean, start_value: string, end_value: string, timezone: string) =>
      invoke<{ id: string; revision: number }>("planner_create_work_session", {
        input: { task_id, all_day, start_value, end_value, timezone },
      });
    const a = await make("Spans A"),
      b = await make("Spans B");
    await session(a.id, false, "2026-03-09T23:30:00Z", "2026-03-10T23:00:00Z", "Europe/Zurich");
    await session(a.id, true, "2026-03-12", "2026-03-14", "Europe/Zurich");
    const cancelled = await session(a.id, true, "2026-04-01", "2026-04-02", "UTC");
    await invoke("planner_cancel_work_session", { id: cancelled.id, expectedRevision: cancelled.revision });
    await session(b.id, false, "2026-05-01T22:00:00-07:00", "2026-05-01T23:00:00-07:00", "America/Los_Angeles");
    const spans =
      await invoke<{ task_id: string; first_day: string; last_day: string; sessions: number }[]>("planner_task_spans");
    expect(spans.find((span) => span.task_id === a.id)).toEqual({
      task_id: a.id,
      first_day: "2026-03-10",
      last_day: "2026-03-13",
      sessions: 2,
    });
    expect(spans.find((span) => span.task_id === b.id)).toMatchObject({
      first_day: "2026-05-01",
      last_day: "2026-05-01",
    });
  });
});
