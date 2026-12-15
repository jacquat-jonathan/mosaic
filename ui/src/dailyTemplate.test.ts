import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { api } from "./ipc/api";
import { mockCommands, resetMock } from "./ipc/mock";
import { useVault } from "./state/vault";
import { ensurePlanningTemplate, PLANNING_TEMPLATE, planningTemplatePath } from "./dailyTemplate";
import { fillTemplate } from "./daily";

const sync = async () => useVault.setState({ entries: await api.list("", true) });
beforeEach(async () => {
  resetMock();
  useVault.setState({ vault: { root: "/mock/vault", name: "vault" } });
  vi.spyOn(useVault.getState(), "refresh").mockImplementation(sync);
  await sync();
});
afterEach(() => vi.restoreAllMocks());

test("the planning template has the sections Morning plan and End of day fill", () => {
  const note = fillTemplate(PLANNING_TEMPLATE, new Date(2026, 11, 15, 8, 0));
  expect(note).toContain("# 2026-12-15");
  expect(note).toContain("Tuesday");
  expect(note.match(/^## Today$/gm)).toHaveLength(1);
  expect(note.match(/^## End of day$/gm)).toHaveLength(1);
});

test("is created in the templates folder, and an existing note there is kept as it is", async () => {
  expect(await planningTemplatePath()).toBe("Templates/Daily planning.md");
  expect(await ensurePlanningTemplate()).toEqual({ path: "Templates/Daily planning.md", created: true });
  expect((await api.read("Templates/Daily planning.md")).content).toBe(PLANNING_TEMPLATE);
  await mockCommands.writeFile("Templates/Daily planning.md", "# Mine\n", null, "");
  await sync();
  expect(await ensurePlanningTemplate()).toEqual({ path: "Templates/Daily planning.md", created: false });
  expect((await api.read("Templates/Daily planning.md")).content).toBe("# Mine\n");
});
