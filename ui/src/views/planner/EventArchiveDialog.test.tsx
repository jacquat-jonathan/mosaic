// @vitest-environment jsdom
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";
import { api } from "../../ipc/api";
import type { PlannerEvent } from "../../ipc/types";
import { EventArchiveDialog } from "./EventArchiveDialog";
const item: PlannerEvent = {
  id: "event",
  series_id: null,
  title: "Release",
  description: "",
  location: "",
  meeting_url: null,
  participants: [],
  epic_id: null,
  color: null,
  all_day: true,
  start_value: "2026-11-12",
  end_value: "2026-11-13",
  timezone: "UTC",
  recurrence_rule: null,
  revision: 1,
  created_at: "",
  updated_at: "",
  archived_at: "2026-10-29",
  trashed_at: null,
};
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});
test("archive load errors remain distinct from empty results and retry", async () => {
  vi.spyOn(api, "plannerEvents").mockRejectedValueOnce(new Error("offline")).mockResolvedValue([]);
  render(<EventArchiveDialog onClose={vi.fn()} onChange={vi.fn()} />);
  expect(await screen.findByText("offline")).toBeTruthy();
  expect(screen.queryByText("No events here.")).toBeNull();
  await userEvent.click(screen.getByRole("button", { name: "Retry archived events" }));
  expect(await screen.findByText("No events here.")).toBeTruthy();
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("radio", { name: "Archive" })));
});
test("archive actions serialize and return focus after a restored row disappears", async () => {
  vi.spyOn(api, "plannerEvents").mockResolvedValueOnce([item]).mockResolvedValue([]);
  let finish!: () => void;
  const restore = vi.spyOn(api, "restorePlannerEvent").mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = () => resolve({ ...item, archived_at: null });
      }),
  );
  render(<EventArchiveDialog onClose={vi.fn()} onChange={vi.fn()} />);
  const action = await screen.findByRole("button", { name: "Restore" });
  await userEvent.click(action);
  expect(action).toHaveProperty("disabled", true);
  await userEvent.click(action);
  expect(restore).toHaveBeenCalledTimes(1);
  finish();
  expect(await screen.findByText("No events here.")).toBeTruthy();
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("radio", { name: "Archive" })));
});
test("a read-only synced event can leave the archive, but is not deleted or brought back from Deleted", async () => {
  const guests = { ...item, id: "guests", title: "Dinner" },
    gone = { ...item, id: "gone", title: "Cancelled talk", trashed_at: "2026-10-30" };
  vi.spyOn(api, "plannerEvents").mockResolvedValue([item, guests, gone]);
  const trash = vi.spyOn(api, "trashPlannerEvent"),
    restore = vi.spyOn(api, "restorePlannerEvent");
  render(
    <EventArchiveDialog
      readOnly={(event) => (event.id === "event" ? null : "it has attendees, and changing it could send them e-mail")}
      onClose={vi.fn()}
      onChange={vi.fn()}
    />,
  );
  const rows = await screen.findAllByRole("listitem");
  expect(rows.map((row) => row.querySelector("strong")?.textContent)).toEqual(["Release", "Dinner"]);
  // An event of Mosaic's own has both actions; the read-only one only the way back to the Calendar.
  expect(within(rows[0]).getByRole("button", { name: "Delete" })).toBeTruthy();
  expect(within(rows[1]).queryByRole("button", { name: "Delete" })).toBeNull();
  expect(within(rows[1]).getByRole("button", { name: "Restore" })).toBeTruthy();
  expect(
    within(rows[1]).getByText(
      "Can't be deleted here because it has attendees, and changing it could send them e-mail.",
    ),
  ).toBeTruthy();
  await userEvent.click(screen.getByRole("radio", { name: "Deleted" }));
  const deleted = screen.getAllByRole("listitem");
  expect(deleted).toHaveLength(1);
  expect(within(deleted[0]).queryByRole("button")).toBeNull();
  expect(
    within(deleted[0]).getByText(
      "Can't be restored here because it has attendees, and changing it could send them e-mail.",
    ),
  ).toBeTruthy();
  expect(trash).not.toHaveBeenCalled();
  expect(restore).not.toHaveBeenCalled();
});
