import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../ipc/api";
import { mockCommands, resetMock } from "../ipc/mock";
import { useUi } from "../state/ui";
import { useVault } from "../state/vault";
import { openWorkflowGallery } from "./galleryPicker";
import { WORKFLOW_GALLERY } from "./gallery";
import {
  NEEDS_SHELL,
  listUserTemplates,
  saveUserTemplate,
  templateContent,
  templateFromSource,
  userTemplatePaths,
} from "./userTemplates";

/** The vault's files as the store lists them, from the mock. */
async function syncEntries() {
  useVault.setState({ entries: await api.list("", true) });
}

beforeEach(async () => {
  resetMock();
  useVault.setState({ vault: { root: "/mock/vault", name: "vault" } });
  vi.spyOn(useVault.getState(), "refresh").mockImplementation(syncEntries);
  await syncEntries();
});
afterEach(() => vi.restoreAllMocks());

describe("your own ready-made workflows", () => {
  it("are stored with shell commands off and say they needed them", () => {
    const source =
      '---\nname: deploy\ndescription: "Deploys"\nschedule: daily 08:00\nshell: on\nmay-change: [Reports, "planner:"]\nweb: true\nmodel: opus\n---\nRun the deploy.\n';
    const text = templateContent(source, false);
    expect(text).not.toMatch(/^shell:/m);
    expect(text).not.toMatch(/^name:/m);
    expect(text).toMatch(/^needs-shell: true$/m);
    expect(text).toContain("schedule: daily 08:00");
    expect(text.endsWith("Run the deploy.\n")).toBe(true);
    const t = templateFromSource("Agents/Workflow templates/Deploy.md", text);
    expect(t).toMatchObject({
      id: "yours:Agents/Workflow templates/Deploy.md",
      title: "Deploy",
      description: "Deploys",
      schedule: "daily 08:00",
      mayChange: ["Reports", "planner:"],
      review: false,
      shell: false,
      needsShell: NEEDS_SHELL,
      model: "opus",
      web: true,
      instructions: "Run the deploy.",
    });
  });

  it("keep a workflow without shell commands as it was, and review everything without folders", () => {
    const text = templateContent("Summarize the note.\n", false);
    expect(text).toBe("---\n---\nSummarize the note.\n");
    const t = templateFromSource("Agents/Workflow templates/Sum.md", text);
    expect(t.needsShell).toBeUndefined();
    expect(t.review).toBe(true);
    expect(t.description).toBe("Summarize the note.");
    expect(templateFromSource("x/Ask.md", '---\nrun-on: [Note, bogus]\nask: "Which?"\n---\nGo.').runOn).toEqual([
      "note",
    ]);
    expect(() => templateContent("---\n- a list\n---\nGo.", false)).toThrow(/YAML/);
  });

  it("are saved in the vault, never become workflows, and are listed under Yours above the built-in ones", async () => {
    await mockCommands.createFile("Agents/Deploy.md", "---\nschedule: daily 08:00\nshell: on\n---\nDeploy.\n", "");
    await syncEntries();
    const path = await saveUserTemplate("Agents/Deploy.md", true, "My deploy");
    expect(path).toBe("Agents/Workflow templates/My deploy.md");
    expect(await saveUserTemplate("Agents/Deploy.md", true, "My deploy")).toBe(
      "Agents/Workflow templates/My deploy 1.md",
    );
    await expect(saveUserTemplate("Agents/Deploy.md", true, "a/b")).rejects.toThrow(/file path/);
    expect((await mockCommands.agents()).map((a) => a.path)).toEqual(["Agents/Deploy.md"]);
    expect(userTemplatePaths()).toEqual([
      "Agents/Workflow templates/My deploy 1.md",
      "Agents/Workflow templates/My deploy.md",
    ]);
    expect((await listUserTemplates()).map((t) => t.title)).toEqual(["My deploy 1", "My deploy"]);

    const openPicker = vi.fn();
    useUi.setState({ openPicker });
    await openWorkflowGallery();
    const spec = openPicker.mock.calls[0][0];
    expect(spec.items.slice(0, 3).map((i: { label: string; group: string }) => [i.label, i.group])).toEqual([
      ["My deploy 1", "Yours"],
      ["My deploy", "Yours"],
      [WORKFLOW_GALLERY[0].title, "Ready-made"],
    ]);
    expect(spec.items[0].removable).toBe(true);
    expect(spec.items[2].removable).toBeUndefined();
  });

  it("can be removed from the picker, after asking", async () => {
    await mockCommands.createFile("Agents/Workflow templates/Old.md", "---\n---\nOld.\n", "");
    await syncEntries();
    const openPicker = vi.fn();
    const ask = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    useUi.setState({ openPicker, ask });
    const remove = vi.spyOn(useVault.getState(), "remove").mockImplementation(async (path) => {
      const trashed = await api.remove(path);
      await syncEntries();
      return trashed;
    });
    await openWorkflowGallery();
    const spec = openPicker.mock.calls[0][0];
    spec.remove.run(spec.items[0]);
    await vi.waitFor(() => expect(openPicker).toHaveBeenCalledTimes(2));
    expect(remove).not.toHaveBeenCalled();
    spec.remove.run(spec.items[0]);
    await vi.waitFor(() => expect(openPicker).toHaveBeenCalledTimes(3));
    expect(remove).toHaveBeenCalledWith("Agents/Workflow templates/Old.md");
    expect(openPicker.mock.calls[2][0].items.some((i: { group?: string }) => i.group === "Yours")).toBe(false);
  });
});
