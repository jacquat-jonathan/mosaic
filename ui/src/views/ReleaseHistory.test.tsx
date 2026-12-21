// @vitest-environment jsdom
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { api } from "../ipc/api";
import { hideReleaseHistory, showReleaseHistory, useReleaseHistory } from "../state/releaseHistory";
import { useUpdateFlow } from "../state/updates";
import { AboutSettings } from "./AboutSettings";
import { ReleaseHistory } from "./ReleaseHistory";

vi.mock("../state/releaseHistory", async (original) => ({
  ...(await original<typeof import("../state/releaseHistory")>()),
  loadReleaseHistory: async () => [
    { version: "0.3.0", date: "2026-10-03", notes: ["**Graph view:** see links", "Faster search"] },
    { version: "0.2.0", date: "2026-10-02", notes: ["Board fixes"] },
  ],
}));

beforeEach(() => {
  hideReleaseHistory();
  useUpdateFlow.setState({ log: [], phase: "idle", error: null, check: null, checking: false, checkError: null });
  vi.spyOn(api, "updateStatus").mockResolvedValue({
    version: "0.3.0",
    commit: "commit",
    app_path: "/Applications/Mosaic.app",
    running: false,
    ready_to_install: false,
    last_install_error: null,
    location_problem: null,
  });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

test("About & updates opens the history of every version, marking the installed one", async () => {
  const user = userEvent.setup();
  render(
    <>
      <AboutSettings />
      <ReleaseHistory />
    </>,
  );
  await user.click(await screen.findByRole("button", { name: "View release notes" }));
  const list = await screen.findByRole("region", { name: "Release notes by version" });
  const headings = within(list)
    .getAllByRole("heading", { level: 3 })
    .map((heading) => heading.textContent);
  expect(headings).toEqual(["0.3.0 2026-10-03Installed", "0.2.0 2026-10-02"]);
  // The notes stay English by decision; the badge beside the version is interface text.
  expect(within(list).getByText("Installed").closest("[data-untranslated]")).toBeNull();
  expect(list.querySelector(".about-release li")?.closest("[data-untranslated]")).not.toBeNull();
  await user.click(screen.getByRole("button", { name: "Done" }));
  expect(useReleaseHistory.getState().open).toBe(false);
});

test("releases found by the last check come first, and notes can be searched or narrowed to a version", async () => {
  const user = userEvent.setup();
  useUpdateFlow.setState({
    check: {
      latest_version: "0.4.0",
      update_available: true,
      releases: [{ version: "0.4.0", date: "2026-10-04", notes: ["Search in canvases"] }],
    },
  });
  showReleaseHistory();
  render(<ReleaseHistory />);
  const list = await screen.findByRole("region", { name: "Release notes by version" });
  expect(within(list).getAllByRole("heading", { level: 3 })[0].textContent).toBe("0.4.0 2026-10-04Available");
  const search = screen.getByRole("searchbox", { name: "Search release notes" });
  await user.type(search, "search");
  expect(within(list).getByText("Search in canvases")).toBeTruthy();
  expect(within(list).getByText("Faster search")).toBeTruthy();
  expect(within(list).queryByText("Board fixes")).toBeNull();
  await user.selectOptions(screen.getByRole("combobox", { name: "Version" }), "0.3.0");
  expect(within(list).queryByText("Search in canvases")).toBeNull();
  expect(within(list).getByText("Faster search")).toBeTruthy();
  await user.clear(search);
  await user.type(search, "nothing like this");
  expect(within(list).getByText("No release notes match “nothing like this” in 0.3.0.")).toBeTruthy();
  await user.clear(search);
  await user.type(search, "0.2");
  await user.selectOptions(screen.getByRole("combobox", { name: "Version" }), "");
  expect(within(list).getByText("Board fixes")).toBeTruthy();
});
