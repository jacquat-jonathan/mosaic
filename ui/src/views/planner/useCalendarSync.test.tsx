// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { api } from "../../ipc/api";
import { calendarSync, onCalendarSyncChanged, type SyncOverview } from "../../ipc/calendarSync";
import { mockCommands, mockInvoke, resetMock } from "../../ipc/mock";
import type { PlannerEvent } from "../../ipc/types";
import { useVault } from "../../state/vault";
import { syncAttention, syncedCalendars, useCalendarSync } from "./useCalendarSync";

const hook = (op: string, args: Record<string, unknown> = {}) => mockInvoke("mock_calendar_sync", { op, ...args });
const connect = () =>
  calendarSync.connectCaldav({
    name: "iCloud",
    server: "https://caldav.icloud.com",
    username: "ada@example.com",
    password: "app-password-for-the-test",
    timezone: "UTC",
  });

/** Lets what React and the mock have already started finish: no clock is waited for. */
const settled = () => act(async () => {});

beforeEach(async () => {
  resetMock();
  useVault.setState({ vault: await mockCommands.openVault("/mock/vault") });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  useVault.setState({ vault: null });
});

test("a vault with no account asks once and offers nothing", async () => {
  const overview = vi.spyOn(calendarSync, "overview"),
    infos = vi.spyOn(calendarSync, "eventInfos");
  const { result, rerender } = renderHook(() => useCalendarSync("/mock/vault", () => true));
  await waitFor(() => expect(overview).toHaveBeenCalledTimes(1));
  // Rendering again, with another function for "is this view current", asks nothing new.
  // A request starts in the effect that `rerender` has run by the time it returns; `settled`
  // lets one that had started answer.
  rerender();
  await settled();
  expect(overview).toHaveBeenCalledTimes(1);
  expect(result.current.calendars).toEqual([]);
  expect(result.current.attention).toEqual([]);
  expect(result.current.info("anything")).toBeNull();
  expect(result.current.info(null)).toBeNull();
  expect(infos).not.toHaveBeenCalled();
});

test("without a vault, or once the view is not current, nothing is asked", async () => {
  const overview = vi.spyOn(calendarSync, "overview");
  renderHook(() => useCalendarSync("", () => true));
  renderHook(() => useCalendarSync("/mock/vault", () => false));
  await settled();
  expect(overview).not.toHaveBeenCalled();
});

test("synced calendars and each event's state follow the accounts and the planner", async () => {
  const account = await connect();
  const { result, unmount } = renderHook(() => useCalendarSync("/mock/vault", () => true));
  expect(result.current.calendars).toEqual([]);

  // Switching calendars on is announced: the hook reads again by itself.
  await act(async () => {
    for (const calendar of account.calendars) await calendarSync.setCalendar(calendar.id, { enabled: true });
  });
  await waitFor(() => expect(result.current.calendars).toHaveLength(3));
  expect(result.current.calendars.map((item) => [item.label, item.writable])).toEqual([
    ["Personal (iCloud)", true],
    ["Work (iCloud)", true],
    ["Holidays (iCloud)", false],
  ]);
  const events = (await api.plannerEvents(false, false)) as PlannerEvent[];
  const planning = events.find((item) => item.title === "Sprint planning")!,
    dentist = events.find((item) => item.title === "Dentist")!;
  await waitFor(() => expect(result.current.info(planning.id)).not.toBeNull());
  expect(result.current.info(planning.id)).toMatchObject({
    read_only: "organizer_is_someone_else",
    read_only_explanation: "someone else organizes it",
  });
  expect(result.current.info(dentist.id)).toMatchObject({ read_only: null, pending: false });

  // An edit in the planner now waits to be sent: the planner's change brings it here.
  await act(async () => {
    await api.updatePlannerEvent(dentist.id, {
      title: "Dentist, moved",
      description: "",
      location: "",
      meeting_url: null,
      participants: [],
      epic_id: null,
      color: null,
      all_day: false,
      start_value: dentist.start_value,
      end_value: dentist.end_value,
      timezone: "UTC",
      recurrence_rule: null,
      expected_revision: dentist.revision,
    });
  });
  await waitFor(() => expect(result.current.info(dentist.id)).toMatchObject({ pending: true }));

  // After the view is gone, an announcement reads nothing.
  unmount();
  // A listener of the test's own, added after the view's: once it has heard the announcement,
  // the view's would have heard it too.
  const overview = vi.spyOn(calendarSync, "overview"),
    heard = vi.fn(),
    stop = await onCalendarSyncChanged(heard);
  await hook("account", { set: {} });
  await waitFor(() => expect(heard).toHaveBeenCalled());
  await settled();
  expect(overview).not.toHaveBeenCalled();
  stop();
});

test("an event whose change the service can't take is marked in the grid, and no other", async () => {
  const account = await connect();
  const personal = account.calendars.find((item) => item.name === "Personal")!;
  await calendarSync.setCalendar(personal.id, { enabled: true });
  const made = await calendarSync.createEvent(
    {
      title: "Retreat",
      description: "",
      location: "",
      meeting_url: null,
      participants: [],
      epic_id: null,
      color: null,
      all_day: false,
      start_value: "2026-11-02T09:00:00Z",
      end_value: "2026-11-02T10:00:00Z",
      timezone: "UTC",
      recurrence_rule: null,
    },
    personal.id,
  );
  const { result } = renderHook(() => useCalendarSync("/mock/vault", () => true));
  await waitFor(() => expect(result.current.info(made.id)).not.toBeNull());
  expect(result.current.mark(made.id)).toBeNull();
  await act(() => hook("unsendable", { event_id: made.id, sentence: "it can't repeat this way" }));
  await waitFor(() =>
    expect(result.current.mark(made.id)).toEqual({ unsent: "it can't repeat this way", fixed: null }),
  );
  expect(result.current.mark("no-such-event")).toBeNull();
  // A read-only event is marked as such, so the grid offers no handle the planner would refuse.
  await act(async () => {
    for (const calendar of account.calendars) await calendarSync.setCalendar(calendar.id, { enabled: true });
  });
  const planning = ((await api.plannerEvents(false, false)) as PlannerEvent[]).find(
    (item) => item.title === "Sprint planning",
  )!;
  await waitFor(() => expect(result.current.mark(planning.id)).toEqual({ unsent: null, fixed: "all" }));
});

test("accounts that can't be read leave the calendar as it is without them", async () => {
  await connect();
  const overview = vi.spyOn(calendarSync, "overview").mockRejectedValue({ code: "io", message: "no" });
  const { result } = renderHook(() => useCalendarSync("/mock/vault", () => true));
  await waitFor(() => expect(overview).toHaveBeenCalled());
  expect(result.current.calendars).toEqual([]);
  expect(result.current.attention).toEqual([]);
});

const overviewOf = async (): Promise<SyncOverview> => calendarSync.overview();

test("what needs the person is said above the calendar, one sentence each", async () => {
  expect(syncAttention(null)).toEqual([]);
  expect(syncedCalendars(null)).toEqual([]);
  expect(syncAttention(await overviewOf())).toEqual([]);

  const account = await connect();
  await calendarSync.setCalendar(account.calendars[0].id, { enabled: true });
  expect(syncAttention(await overviewOf())).toEqual([]);

  await hook("server_removes", { calendar: "Personal", count: 3 });
  await calendarSync.now();
  await hook("account", { set: { status: "needs_credentials" } });
  const conflicted = { ...(await overviewOf()), open_conflicts: 2 };
  expect(syncAttention(conflicted)).toEqual([
    "“iCloud” is not syncing: it needs your password.",
    "Sync of “Personal” stopped before deleting 3 events. Nothing is deleted until you decide.",
    "Sync replaced 2 changes you made in Mosaic. Your versions are kept for you to restore.",
  ]);
  expect(
    syncAttention({
      ...conflicted,
      open_conflicts: 1,
      accounts: conflicted.accounts.map((item) => ({
        ...item,
        kind: "google",
        calendars: item.calendars.map((calendar) => ({
          ...calendar,
          needs_confirmation: calendar.needs_confirmation && { ...calendar.needs_confirmation, deletions: 1 },
        })),
      })),
    }),
  ).toEqual([
    "“iCloud” is not syncing: it needs you to sign in again.",
    "Sync of “Personal” stopped before deleting 1 event. Nothing is deleted until you decide.",
    "Sync replaced 1 change you made in Mosaic. Your versions are kept for you to restore.",
  ]);
  // How an account signs in again comes from its kind in the host's list, whatever it is called.
  expect(
    syncAttention({
      ...conflicted,
      open_conflicts: 0,
      kinds: [{ id: "other", name: "Other", description: "", sign_in: "browser", presets: [] }],
      accounts: conflicted.accounts.map((item) => ({ ...item, kind: "other", calendars: [] })),
    }),
  ).toEqual(["“iCloud” is not syncing: it needs you to sign in again."]);

  // A copy of a vault says that one thing, in the core's words, and takes no new events.
  await hook("vault_copy");
  const copy = await overviewOf();
  expect(syncAttention(copy)).toEqual([
    "This vault is a copy of the one its calendar accounts were connected in (restored from a backup, or duplicated); calendars are not synced here until you choose to sync from this copy.",
  ]);
  expect(syncedCalendars(copy).every((item) => !item.writable)).toBe(true);
});

test("an event's sync state that can't be read is not taken for an event that doesn't sync", async () => {
  const account = await connect();
  await calendarSync.setCalendar(account.calendars[0].id, { enabled: true });
  const infos = vi.spyOn(calendarSync, "eventInfos").mockRejectedValue(new Error("planner busy"));
  const { result } = renderHook(() => useCalendarSync("/mock/vault", () => true));
  await waitFor(() => expect(infos).toHaveBeenCalled());
  await settled();
  // The view's own read failed, so it asks again, and that fails too: no answer is made up.
  await expect(result.current.infoNow("any-event")).rejects.toThrow("planner busy");
  infos.mockResolvedValue([]);
  await expect(result.current.infoNow("any-event")).resolves.toBeNull();
});

test("a vault with no calendar account never has its events held up by a failed sync read", async () => {
  // The view's first read fails, so it isn't known yet whether there is an account at all.
  const overview = vi.spyOn(calendarSync, "overview").mockRejectedValueOnce(new Error("planner busy"));
  const infos = vi.spyOn(calendarSync, "eventInfos").mockRejectedValue(new Error("planner busy"));
  const { result } = renderHook(() => useCalendarSync("/mock/vault", () => true));
  await waitFor(() => expect(overview).toHaveBeenCalledTimes(1));
  await settled();
  // Asked again, the mock says there is no account: the event is changeable.
  await expect(result.current.infoNow("any-event")).resolves.toBeNull();
  expect(infos).toHaveBeenCalledTimes(1);
  // Once read, "no account" is known for the session: a later failure to read the accounts
  // changes nothing.
  overview.mockRejectedValue(new Error("planner busy"));
  await expect(result.current.infoNow("any-event")).resolves.toBeNull();
});

test("when neither the accounts nor the events can be read, no event is taken as one that doesn't sync", async () => {
  // Nothing has been read this session, and every read fails: whether the vault has an account
  // is not known, so the event's state isn't made up.
  const overview = vi.spyOn(calendarSync, "overview").mockRejectedValue(new Error("planner busy"));
  const infos = vi.spyOn(calendarSync, "eventInfos").mockRejectedValue(new Error("planner busy"));
  const { result } = renderHook(() => useCalendarSync("/mock/vault", () => true));
  await waitFor(() => expect(overview).toHaveBeenCalledTimes(1));
  await settled();
  await expect(result.current.infoNow("any-event")).rejects.toThrow("planner busy");
  expect(infos).toHaveBeenCalledTimes(1);
  // The accounts can be read again, and there are none: the event is changeable from then on.
  overview.mockRestore();
  await expect(result.current.infoNow("any-event")).resolves.toBeNull();
});

test("a vault whose account is known keeps refusing to guess while its events can't be read", async () => {
  const account = await connect();
  await calendarSync.setCalendar(account.calendars[0].id, { enabled: true });
  const overview = vi.spyOn(calendarSync, "overview"),
    infos = vi.spyOn(calendarSync, "eventInfos").mockRejectedValue(new Error("planner busy"));
  const { result } = renderHook(() => useCalendarSync("/mock/vault", () => true));
  await waitFor(() => expect(infos).toHaveBeenCalled());
  await settled();
  // The account was read before the events' state failed; a later failure to read the accounts
  // doesn't make it go away.
  overview.mockRejectedValue(new Error("planner busy"));
  await expect(result.current.infoNow("any-event")).rejects.toThrow("planner busy");
});

test("an account found only when the event is deleted still refuses a guess", async () => {
  const account = await connect();
  await calendarSync.setCalendar(account.calendars[0].id, { enabled: true });
  vi.spyOn(calendarSync, "overview").mockRejectedValueOnce(new Error("planner busy"));
  const infos = vi.spyOn(calendarSync, "eventInfos").mockRejectedValue(new Error("planner busy"));
  const { result } = renderHook(() => useCalendarSync("/mock/vault", () => true));
  await settled();
  expect(infos).not.toHaveBeenCalled();
  await expect(result.current.infoNow("any-event")).rejects.toThrow("planner busy");
});
