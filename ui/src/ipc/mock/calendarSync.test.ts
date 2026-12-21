// @vitest-environment jsdom
// The mock's calendar accounts behave like the host's commands for every state the views show.
import { beforeEach, describe, expect, test, vi } from "vitest";
import { api } from "../api";
import { calendarSync, onCalendarSyncChanged } from "../calendarSync";
import { mockCommands, mockInvoke, resetMock } from "../mock";
import type { CreatePlannerEvent, PlannerEvent } from "../types";
import {
  ACCESS_NOT_CONFIRMED,
  CLIENT_MISSING,
  GUARD_CHANGED,
  MICROSOFT_REMOVED,
  PASSWORD_MISSING,
  SIGN_IN_MISSING,
  SIGN_IN_WAITING,
  VAULT_COPY,
} from "./calendarSync";
import { M } from "./state";
import { useVault } from "../../state/vault";

const PASSWORD = "app-password-for-the-test";
const CLIENT_SECRET = "test-client-secret";
const hook = (op: string, args: Record<string, unknown> = {}) => mockInvoke("mock_calendar_sync", { op, ...args });
const refuses = (promise: Promise<unknown>, code: string, message?: string | RegExp) =>
  expect(promise).rejects.toMatchObject(message ? { code, message: expect.stringMatching(message) } : { code });

const connect = (password = PASSWORD) =>
  calendarSync.connectCaldav({
    name: "",
    server: "https://caldav.icloud.com",
    username: "ada@example.com",
    password,
    timezone: "UTC",
  });
const event = (title: string): CreatePlannerEvent => ({
  title,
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
});
const calendarNamed = async (name: string) => {
  const overview = await calendarSync.overview();
  const found = overview.accounts.flatMap((account) => account.calendars).find((item) => item.name === name);
  if (!found) throw new Error(`no calendar ${name}`);
  return found;
};
const events = () => api.plannerEvents(false, true) as Promise<PlannerEvent[]>;
const titled = async (title: string) => (await events()).find((item) => item.title === title)!;

beforeEach(() => {
  resetMock();
  useVault.setState({ vault: null });
});

describe("accounts", () => {
  test("a vault without accounts lists the account kinds and nothing else", async () => {
    const overview = await calendarSync.overview();
    expect(overview.accounts).toEqual([]);
    expect(overview.kinds.map((kind) => [kind.id, kind.sign_in])).toEqual([
      ["caldav", "password"],
      ["google", "browser"],
      ["microsoft", "browser"],
    ]);
    expect(overview.kinds[0].presets.map((preset) => preset.id)).toEqual(["icloud", "fastmail", "nextcloud", "other"]);
    expect(overview).toMatchObject({ vault_copy: false, open_conflicts: 0, signing_in: false });
    expect(await calendarSync.eventInfos()).toEqual([]);
    expect(await calendarSync.conflicts()).toEqual([]);
    expect(await calendarSync.log()).toEqual([]);
    expect(await calendarSync.now()).toEqual({ started: [], queued: [] });
  });

  test("connecting imports nothing, and the password is in no answer and not in the mock's state", async () => {
    const account = await connect();
    expect(account).toMatchObject({ kind: "caldav", name: "ada@example.com", status: "active", running: false });
    expect(account.calendars.map((item) => [item.name, item.enabled, item.server_read_only])).toEqual([
      ["Personal", false, false],
      ["Work", false, false],
      ["Holidays", false, true],
    ]);
    expect(await events()).toEqual([]);
    expect(JSON.stringify(account)).not.toContain(PASSWORD);
    expect(JSON.stringify(await calendarSync.overview())).not.toContain(PASSWORD);
    expect(JSON.stringify(M.sync)).not.toContain(PASSWORD);
  });

  test("a connection is refused with the core's sentences", async () => {
    await refuses(connect("wrong"), "invalid", /^the calendar server refused the sign-in$/);
    await refuses(
      calendarSync.connectCaldav({ name: "", server: " ", username: "ada", password: PASSWORD, timezone: "UTC" }),
      "invalid",
    );
    await refuses(
      calendarSync.connectCaldav({
        name: "",
        server: "https://dav.example",
        username: " ",
        password: "",
        timezone: "UTC",
      }),
      "invalid",
    );
    await refuses(mockCommands.calendarSyncOverview("999"), "stale_session");
    expect((await calendarSync.overview()).accounts).toEqual([]);
  });

  test("a secret that is not in the Keychain asks for it again, with no wait and nothing imported twice", async () => {
    const account = await connect();
    await calendarSync.setCalendar((await calendarNamed("Personal")).id, { enabled: true });
    const before = (await events()).map((item) => item.id);
    await hook("keychain_lost");
    expect(await calendarSync.now(account.id)).toEqual({ started: [account.id], queued: [] });
    expect((await calendarSync.overview()).accounts[0]).toMatchObject({
      status: "needs_credentials",
      status_detail: PASSWORD_MISSING,
      retry_at: null,
      last_error: null,
      needs_client: false,
    });
    expect(await calendarSync.preview(account.id, [])).toMatchObject({
      dry_run: true,
      outcome: { kind: "needs_credentials" },
      calendars: [],
    });
    expect(await calendarSync.updatePassword(account.id, PASSWORD)).toMatchObject({ status: "active" });
    expect((await events()).map((item) => item.id)).toEqual(before);
    expect(JSON.stringify(M.sync)).not.toContain(PASSWORD);

    // A Google account: the client first, then the sign-in.
    await calendarSync.saveGoogleClient({ clientId: "test-client-id", clientSecret: CLIENT_SECRET });
    const google = await calendarSync.signInGoogle({ name: "Google", address: "ada@example.com", timezone: "UTC" });
    await hook("keychain_lost");
    await calendarSync.now(google.id);
    const waiting = () => calendarSync.overview().then((overview) => overview.accounts[1]);
    expect(await waiting()).toMatchObject({
      status: "needs_credentials",
      status_detail: CLIENT_MISSING,
      needs_client: true,
    });
    expect((await calendarSync.overview()).google_client).toEqual({ client_id: "test-client-id", ready: false });
    await refuses(calendarSync.reauthorize(google.id), "invalid", /^enter the OAuth client id and secret/);
    await calendarSync.saveGoogleClient({ clientId: "test-client-id", clientSecret: CLIENT_SECRET });
    expect(await waiting()).toMatchObject({ status: "needs_credentials", needs_client: false });
    expect(await calendarSync.reauthorize(google.id)).toMatchObject({ status: "active", needs_client: false });
    // Only the sign-in gone: the account says which.
    M.sync.accounts[1].secret = false;
    await calendarSync.now(google.id);
    expect(await waiting()).toMatchObject({ status_detail: SIGN_IN_MISSING, needs_client: false });
    expect(JSON.stringify(M.sync) + JSON.stringify(await calendarSync.overview())).not.toContain(CLIENT_SECRET);
  });

  test("a dry run records nothing about a missing secret, and a secret that is back is used again", async () => {
    const account = await connect();
    await calendarSync.setCalendar((await calendarNamed("Personal")).id, { enabled: true });
    await hook("keychain_lost");
    expect(await calendarSync.preview(account.id, [])).toMatchObject({ outcome: { kind: "needs_credentials" } });
    expect((await calendarSync.overview()).accounts[0]).toMatchObject({ status: "active", status_detail: null });
    await calendarSync.now(account.id);
    expect((await calendarSync.overview()).accounts[0]).toMatchObject({ status_detail: PASSWORD_MISSING });
    // The entry is back (a restored Keychain): the next pass puts the account back to syncing.
    M.sync.accounts[0].secret = true;
    await calendarSync.now(account.id);
    expect((await calendarSync.overview()).accounts[0]).toMatchObject({ status: "active", status_detail: null });
  });

  test("a new password is checked, and resumes an account that needed one", async () => {
    const account = await connect();
    await hook("account", {
      set: { status: "needs_credentials", status_detail: "the calendar server refused the sign-in" },
    });
    expect((await calendarSync.overview()).accounts[0]).toMatchObject({ status: "needs_credentials" });
    await refuses(calendarSync.updatePassword(account.id, "wrong"), "invalid", /refused the sign-in/);
    await refuses(calendarSync.updatePassword(account.id, ""), "invalid");
    await refuses(calendarSync.updatePassword("nobody", PASSWORD), "not_found");
    expect(await calendarSync.updatePassword(account.id, PASSWORD)).toMatchObject({
      status: "active",
      status_detail: null,
    });
    await refuses(calendarSync.reauthorize(account.id), "invalid", /doesn't sign in in the browser/);
  });

  test("pausing stops the passes and resuming runs one", async () => {
    const account = await connect();
    const personal = await calendarNamed("Personal");
    expect(await calendarSync.setAccountEnabled(account.id, false)).toMatchObject({ status: "disabled" });
    await calendarSync.setCalendar(personal.id, { enabled: true });
    expect(await events()).toEqual([]);
    expect(await calendarSync.setAccountEnabled(account.id, true)).toMatchObject({ status: "active" });
    expect((await events()).map((item) => item.title).sort()).toEqual(["Dentist", "Lunch with Sam", "Trip to Lisbon"]);
  });

  test("removing an account keeps its events or moves them to Trash", async () => {
    const kept = await connect();
    await calendarSync.setCalendar((await calendarNamed("Personal")).id, { enabled: true });
    expect(await calendarSync.removeAccount(kept.id, false)).toEqual({ notice: null });
    expect((await events()).filter((item) => !item.trashed_at)).toHaveLength(3);
    expect(await calendarSync.eventInfos()).toEqual([]);

    const trashed = await connect();
    await calendarSync.setCalendar((await calendarNamed("Work")).id, { enabled: true });
    await calendarSync.removeAccount(trashed.id, true);
    const after = await events();
    expect(
      after
        .filter((item) => item.trashed_at)
        .map((item) => item.title)
        .sort(),
    ).toEqual(["Focus block", "Sprint planning"]);
    expect((await calendarSync.overview()).accounts).toEqual([]);
    await refuses(calendarSync.removeAccount(trashed.id, false), "not_found");
  });
});

describe("calendars and passes", () => {
  test("the preview says what a first pass would add, and writes nothing", async () => {
    const account = await connect();
    const [personal, work] = account.calendars;
    const report = await calendarSync.preview(account.id, [personal.id, work.id]);
    expect(report).toMatchObject({ dry_run: true, outcome: { kind: "completed" } });
    expect(report.calendars.map((item) => [item.name, item.changes.map((change) => change.title)])).toEqual([
      ["Personal", ["Dentist", "Lunch with Sam", "Trip to Lisbon"]],
      ["Work", ["Sprint planning", "Focus block"]],
    ]);
    expect(report.calendars.every((item) => item.changes.every((change) => change.action === "pull_create"))).toBe(
      true,
    );
    expect(await events()).toEqual([]);
    // With no calendar named, it is the calendars that are on: none yet.
    expect((await calendarSync.preview(account.id, [])).calendars).toEqual([]);
    await refuses(calendarSync.preview(account.id, ["nothing"]), "not_found");
    await refuses(calendarSync.preview("nobody", []), "not_found");
  });

  test("switching a calendar on pulls its events and announces the change", async () => {
    // The views listen as the open vault's session, as in the app.
    useVault.setState({ vault: await mockCommands.openVault("/mock/vault") });
    const heard = vi.fn();
    const stop = await onCalendarSyncChanged(heard);
    await connect();
    const personal = await calendarNamed("Personal");
    const view = await calendarSync.setCalendar(personal.id, { enabled: true });
    expect(view).toMatchObject({ enabled: true, events: 3, needs_confirmation: null });
    expect(view.last_sync_at).not.toBeNull();
    expect(heard.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect((await calendarSync.eventInfos()).map((info) => [info.state, info.pending, info.read_only])).toEqual([
      ["synced", false, null],
      ["synced", false, null],
      ["synced", false, null],
    ]);
    // An announcement of a vault that is no longer the open one is not for this view.
    const before = heard.mock.calls.length;
    await mockCommands.openVault("/mock/other");
    await mockInvoke("mock_calendar_sync", { op: "vault_copy", value: false });
    expect(heard.mock.calls.length).toBe(before);
    stop();
    await mockCommands.openVault("/mock/vault");
    useVault.setState({ vault: null });
    await refuses(calendarSync.setCalendar("nothing", { enabled: true }), "not_found");
  });

  test("events with a foreign organizer or in a read-only calendar can't be changed, with the core's reason", async () => {
    await connect();
    await calendarSync.setCalendar((await calendarNamed("Work")).id, { enabled: true });
    await calendarSync.setCalendar((await calendarNamed("Holidays")).id, { enabled: true });
    const planning = await titled("Sprint planning"),
      holiday = await titled("Public holiday");
    const infos = await calendarSync.eventInfos();
    expect(infos.find((info) => info.event_id === planning.id)).toMatchObject({
      read_only: "organizer_is_someone_else",
      read_only_explanation: "someone else organizes it",
    });
    expect(infos.find((info) => info.event_id === holiday.id)).toMatchObject({
      read_only: "calendar_read_only_on_server",
      read_only_explanation: "its calendar can't be changed from this account",
    });
    await refuses(
      api.updatePlannerEvent(planning.id, { ...event("Mine now"), expected_revision: planning.revision }),
      "invalid",
      /^this event is read-only in Mosaic: someone else organizes it$/,
    );
    expect((await titled("Sprint planning")).revision).toBe(planning.revision);
    // Archiving only hides an event in Mosaic, so it is allowed; Trash would delete it on the server.
    const archived = await api.archivePlannerEvent(holiday.id, holiday.revision);
    await refuses(api.trashPlannerEvent(holiday.id, archived.revision), "invalid", /read-only in Mosaic/);
    const back = await api.restorePlannerEvent(holiday.id, archived.revision);
    expect(back).toMatchObject({ archived_at: null, trashed_at: null });
    // Nothing of a read-only event waits to be sent.
    expect((await calendarSync.eventInfos()).filter((info) => info.pending)).toEqual([]);
  });

  test("a refused change leaves a synced event not waiting, and the planner's own checks answer first", async () => {
    await connect();
    await calendarSync.setCalendar((await calendarNamed("Personal")).id, { enabled: true });
    await calendarSync.setCalendar((await calendarNamed("Work")).id, { enabled: true });
    const dentist = await titled("Dentist"),
      planning = await titled("Sprint planning"),
      waiting = async () =>
        (await calendarSync.eventInfos()).filter((info) => info.pending).map((info) => info.event_id),
      edit = (title: string, revision: number) => ({ ...event(title), expected_revision: revision });
    // As in core: the input, then the revision, then whether the event may be changed.
    await refuses(api.updatePlannerEvent(dentist.id, edit(" ", dentist.revision)), "invalid", /title cannot be empty/);
    await refuses(api.updatePlannerEvent(dentist.id, edit("Late", dentist.revision - 1)), "conflict");
    await refuses(api.trashPlannerEvent(dentist.id, dentist.revision), "invalid", /^Archive an event before/);
    await refuses(api.archivePlannerEvent(dentist.id, dentist.revision - 1), "conflict");
    expect(await waiting()).toEqual([]);
    await refuses(
      api.updatePlannerEvent(planning.id, edit(" ", planning.revision)),
      "invalid",
      /title cannot be empty/,
    );
    await refuses(api.updatePlannerEvent(planning.id, edit("Mine", planning.revision - 1)), "conflict");
    await refuses(api.updatePlannerEvent(planning.id, edit("Mine", planning.revision)), "invalid", /read-only/);
    expect(await waiting()).toEqual([]);
    // What is saved waits, and only that.
    await api.archivePlannerEvent(dentist.id, dentist.revision);
    expect(await waiting()).toEqual([dentist.id]);
  });

  test("a change made in Mosaic waits, and the next pass sends it", async () => {
    await connect();
    const personal = await calendarNamed("Personal");
    await calendarSync.setCalendar(personal.id, { enabled: true });
    const dentist = await titled("Dentist");
    await api.updatePlannerEvent(dentist.id, { ...event("Dentist, moved"), expected_revision: dentist.revision });
    expect((await calendarSync.eventInfos()).find((info) => info.event_id === dentist.id)).toMatchObject({
      pending: true,
    });
    await calendarSync.now();
    expect((await calendarSync.eventInfos()).find((info) => info.event_id === dentist.id)).toMatchObject({
      pending: false,
      state: "synced",
    });
    expect((await calendarSync.log()).map((entry) => [entry.action, entry.title])).toContainEqual([
      "push_update",
      "Dentist, moved",
    ]);
    expect((await calendarSync.log(null, 1)).length).toBe(1);
  });

  test("a pass that would delete most of a calendar is held until the person confirms", async () => {
    await connect();
    const personal = await calendarNamed("Personal");
    await calendarSync.setCalendar(personal.id, { enabled: true });
    await refuses(
      calendarSync.confirmDeletions(personal.id, "", 0),
      "invalid",
      /no deletions waiting for confirmation/,
    );
    await hook("server_removes", { calendar: "Personal", count: 3 });
    await calendarSync.now();
    const held = await calendarNamed("Personal");
    expect(held.needs_confirmation).toMatchObject({ direction: "pull", deletions: 3, total: 3 });
    expect(held.needs_confirmation?.titles).toEqual(["Dentist", "Lunch with Sam", "Trip to Lisbon"]);
    expect((await events()).filter((item) => item.trashed_at)).toEqual([]);
    // Another pass holds them again: nothing is deleted by waiting, and it is a new report.
    await calendarSync.now();
    expect((await events()).filter((item) => item.trashed_at)).toEqual([]);
    const seen = held.needs_confirmation!,
      current = (await calendarNamed("Personal")).needs_confirmation!;
    expect(current.at).not.toBe(seen.at);
    // A confirmation names the report that was shown: the earlier one is refused, as is a
    // count that was never shown, and nothing is deleted.
    await refuses(calendarSync.confirmDeletions(personal.id, seen.at, seen.deletions), "conflict", GUARD_CHANGED);
    await refuses(calendarSync.confirmDeletions(personal.id, current.at, 2), "conflict", GUARD_CHANGED);
    expect((await events()).filter((item) => item.trashed_at)).toEqual([]);
    expect((await calendarNamed("Personal")).needs_confirmation).toEqual(current);

    const after = await calendarSync.confirmDeletions(personal.id, current.at, current.deletions);
    expect(after).toMatchObject({ needs_confirmation: null, events: 0 });
    expect((await events()).filter((item) => item.trashed_at)).toHaveLength(3);
    await refuses(calendarSync.confirmDeletions("nothing", current.at, 3), "not_found");
  });

  test("a few deletions among many are applied without asking", async () => {
    await connect();
    await hook("server_adds", { calendar: "Personal", count: 9, title: "Standup" });
    const personal = await calendarNamed("Personal");
    await calendarSync.setCalendar(personal.id, { enabled: true });
    await hook("server_removes", { calendar: "Personal", count: 1 });
    await calendarSync.now();
    expect((await calendarNamed("Personal")).needs_confirmation).toBeNull();
    expect((await events()).filter((item) => item.trashed_at).map((item) => item.title)).toEqual(["Dentist"]);
  });

  test("an event changed on both sides shows the account's version and keeps Mosaic's to restore", async () => {
    await connect();
    await calendarSync.setCalendar((await calendarNamed("Personal")).id, { enabled: true });
    const dentist = await titled("Dentist");
    await api.updatePlannerEvent(dentist.id, { ...event("Dentist (mine)"), expected_revision: dentist.revision });
    await hook("server_edits", { event_id: dentist.id, title: "Dentist (theirs)" });
    await calendarSync.now();
    expect((await calendarSync.overview()).open_conflicts).toBe(1);
    const [conflict] = await calendarSync.conflicts();
    expect(conflict).toMatchObject({ kind: "both_changed", title: "Dentist (theirs)", local_title: "Dentist (mine)" });
    expect((await events()).find((item) => item.id === dentist.id)?.title).toBe("Dentist (theirs)");

    const restored = await calendarSync.restoreConflict(conflict.id);
    expect(restored.title).toBe("Dentist (mine)");
    expect((await calendarSync.overview()).open_conflicts).toBe(0);
    expect(await calendarSync.conflicts(true)).toHaveLength(1);
    await refuses(calendarSync.restoreConflict(conflict.id), "invalid", /already restored or dismissed/);
    await refuses(calendarSync.dismissConflict(conflict.id), "not_found");
    await refuses(calendarSync.restoreConflict(12345), "not_found");
  });

  test("a conflict can be dismissed to keep the account's version", async () => {
    await connect();
    await calendarSync.setCalendar((await calendarNamed("Personal")).id, { enabled: true });
    const dentist = await titled("Dentist");
    await api.updatePlannerEvent(dentist.id, { ...event("Mine"), expected_revision: dentist.revision });
    await hook("server_edits", { event_id: dentist.id, title: "Theirs" });
    await calendarSync.now();
    const [conflict] = await calendarSync.conflicts();
    await calendarSync.dismissConflict(conflict.id);
    expect(await calendarSync.conflicts()).toEqual([]);
    expect((await events()).find((item) => item.id === dentist.id)?.title).toBe("Theirs");
  });

  test("a calendar whose changes can't be read is listed again on request", async () => {
    await connect();
    const personal = await calendarNamed("Personal");
    await calendarSync.setCalendar(personal.id, { enabled: true });
    await hook("calendar", {
      calendar: "Personal",
      set: { cannot_read_changes: true, last_error: "the server said no" },
    });
    expect(await calendarNamed("Personal")).toMatchObject({ cannot_read_changes: true });
    expect(await calendarSync.relistCalendar(personal.id)).toMatchObject({
      cannot_read_changes: false,
      last_error: null,
    });
    await refuses(calendarSync.relistCalendar("nothing"), "not_found");
  });

  test("an account that waits is not asked before its retry time", async () => {
    const account = await connect();
    await hook("account", {
      set: { last_error: "the server is busy", retry_at: new Date(Date.now() + 600_000).toISOString() },
    });
    await calendarSync.setCalendar((await calendarNamed("Personal")).id, { enabled: true });
    expect(await events()).toEqual([]);
    expect((await calendarSync.overview()).accounts[0]).toMatchObject({
      id: account.id,
      last_error: "the server is busy",
      retry_asked_by_server: false,
    });
  });

  test("Sync now skips the wait Mosaic set itself, once, and never one the server asked for", async () => {
    const account = await connect(),
      later = () => new Date(Date.now() + 600_000).toISOString(),
      shown = async () => (await calendarSync.overview()).accounts[0];
    // The server asked: nobody's pass goes out before the time.
    await hook("account", { set: { last_error: "busy", retry_at: later(), retry_asked_by_server: true } });
    await calendarSync.setCalendar((await calendarNamed("Personal")).id, { enabled: true });
    expect(await calendarSync.now(account.id)).toEqual({ started: [account.id], queued: [] });
    expect(await events()).toEqual([]);
    expect(await shown()).toMatchObject({ last_error: "busy", retry_asked_by_server: true });
    // Busy without saying how long: the person's pass waits a minute after that.
    await hook("account", {
      set: { retry_asked_by_server: false, person_retry_at: new Date(Date.now() + 60_000).toISOString() },
    });
    await calendarSync.now(account.id);
    expect(await events()).toEqual([]);
    // Mosaic's own wait: the person's pass goes out, and clears it.
    await hook("account", { set: { retry_asked_by_server: false, person_retry_at: null } });
    await calendarSync.now(account.id);
    expect(await events()).toHaveLength(3);
    expect(await shown()).toMatchObject({
      last_error: null,
      retry_at: null,
      retry_asked_by_server: false,
      person_retry_at: null,
    });
    // It was one pass: a change made in Mosaic afterwards waits for the time like any other.
    await hook("account", { set: { last_error: "no answer", retry_at: later() } });
    await hook("server_removes", { calendar: "Personal", count: 1 });
    await calendarSync.setCalendar((await calendarNamed("Personal")).id, { readOnly: false });
    expect(await events()).toHaveLength(3);
    // Asked while a pass runs, it is the pass after that one that is the person's.
    await hook("hold_pass");
    await calendarSync.setCalendar((await calendarNamed("Personal")).id, { readOnly: false });
    expect(await calendarSync.now(account.id)).toEqual({ started: [], queued: [account.id] });
    await hook("finish_pass");
    expect((await events()).filter((item) => !item.trashed_at)).toHaveLength(2);
  });
});

describe("passes that take time", () => {
  test("requests while a pass runs become one more pass after it, and what can't overlap is refused", async () => {
    const account = await connect();
    await calendarSync.setCalendar((await calendarNamed("Personal")).id, { enabled: true });
    const running = async () => (await calendarSync.overview()).accounts[0].running;
    await hook("hold_pass");
    expect(await calendarSync.now(account.id)).toEqual({ started: [account.id], queued: [] });
    expect(await running()).toBe(true);
    // The account is syncing: asked again, twice, it is queued once.
    expect(await calendarSync.now(account.id)).toEqual({ started: [], queued: [account.id] });
    expect(await calendarSync.now()).toEqual({ started: [], queued: [account.id] });
    for (const overlapping of [
      calendarSync.preview(account.id, []),
      calendarSync.updatePassword(account.id, PASSWORD),
      calendarSync.removeAccount(account.id, false),
    ])
      await refuses(overlapping, "invalid", /^this account is syncing right now; try again in a moment$/);

    // The pass does its work when it ends, with what the server has then.
    await hook("server_adds", { calendar: "Personal", count: 2, title: "Late" });
    const before = (await events()).length;
    await hook("finish_pass");
    expect((await events()).length).toBe(before + 2);
    // One more pass started for the requests made meanwhile: one, not two.
    expect(await running()).toBe(true);
    await hook("finish_pass");
    expect(await running()).toBe(false);
    await hook("finish_pass");
    expect(await running()).toBe(false);
    // Without the hook passes run at once again.
    await hook("hold_pass", { value: false });
    expect(await calendarSync.now(account.id)).toEqual({ started: [account.id], queued: [] });
    expect(await running()).toBe(false);
  });

  test("deletions confirmed while a pass runs allow that many, and the pass that finds more asks again", async () => {
    await connect();
    await hook("server_adds", { calendar: "Personal", count: 27, title: "Standup" });
    const personal = await calendarNamed("Personal");
    await calendarSync.setCalendar(personal.id, { enabled: true });
    await hook("server_removes", { calendar: "Personal", count: 12 });
    await calendarSync.now();
    const shown = (await calendarNamed("Personal")).needs_confirmation!;
    expect(shown.deletions).toBe(12);
    // A pass is running when the person confirms the 12; the server loses the rest meanwhile.
    await hook("hold_pass");
    await calendarSync.now();
    await hook("server_removes", { calendar: "Personal", count: 18 });
    await calendarSync.confirmDeletions(personal.id, shown.at, shown.deletions);
    await hook("finish_pass");
    await hook("finish_pass");
    expect((await events()).filter((item) => item.trashed_at)).toEqual([]);
    expect((await calendarNamed("Personal")).needs_confirmation).toMatchObject({ deletions: 30, total: 30 });
  });

  test("a confirmation covers the events that were shown: as many others are held again", async () => {
    await connect();
    await hook("server_adds", { calendar: "Personal", count: 27, title: "Standup" });
    const personal = await calendarNamed("Personal");
    await calendarSync.setCalendar(personal.id, { enabled: true });
    await hook("server_removes", { calendar: "Personal", count: 12 });
    await calendarSync.now();
    const shown = (await calendarNamed("Personal")).needs_confirmation!;
    expect(shown.deletions).toBe(12);
    // While the person confirms the 12, those come back on the server and twelve others go.
    await hook("hold_pass");
    await calendarSync.now();
    await hook("server_puts_back", { calendar: "Personal" });
    await hook("server_removes", { calendar: "Personal", count: 12 });
    await calendarSync.confirmDeletions(personal.id, shown.at, shown.deletions);
    await hook("finish_pass");
    await hook("finish_pass");
    // The same number, other events: nothing is deleted, and the new ones are asked about.
    expect((await events()).filter((item) => item.trashed_at)).toEqual([]);
    const again = (await calendarNamed("Personal")).needs_confirmation!;
    expect(again).toMatchObject({ deletions: 12 });
    expect(again.at).not.toBe(shown.at);
    expect(again.titles).not.toEqual(shown.titles);
    // Confirmed in turn, those twelve go.
    await hook("hold_pass", { value: false });
    await calendarSync.confirmDeletions(personal.id, again.at, again.deletions);
    await calendarSync.now();
    expect(
      (await events())
        .filter((item) => item.trashed_at)
        .map((item) => item.title)
        .sort(),
    ).toEqual([...again.titles].sort());
  });
});

describe("events in synced calendars", () => {
  test("a new event goes into a synced calendar and is sent by the next pass", async () => {
    await connect();
    const personal = await calendarNamed("Personal");
    await refuses(
      calendarSync.createEvent(event("Too early"), personal.id),
      "invalid",
      /^events can only be added to a calendar that is being synced$/,
    );
    await calendarSync.setCalendar(personal.id, { enabled: true });
    const made = await calendarSync.createEvent(event("Walk"), personal.id);
    expect((await calendarSync.eventInfos()).find((info) => info.event_id === made.id)).toMatchObject({
      state: "pending_create",
      pending: true,
      calendar_id: personal.id,
    });
    await calendarSync.now();
    expect((await calendarSync.eventInfos()).find((info) => info.event_id === made.id)).toMatchObject({
      state: "synced",
      pending: false,
    });
    await refuses(calendarSync.createEvent(event(" "), personal.id), "invalid");
    await refuses(calendarSync.createEvent(event("Nowhere"), "nothing"), "not_found");
  });

  test("events can't be added to a calendar that is read-only on either side", async () => {
    await connect();
    const holidays = await calendarNamed("Holidays"),
      work = await calendarNamed("Work");
    await calendarSync.setCalendar(holidays.id, { enabled: true });
    await calendarSync.setCalendar(work.id, { enabled: true, readOnly: true });
    await refuses(
      calendarSync.createEvent(event("Mine"), holidays.id),
      "invalid",
      /^events can't be added to this calendar: it can't be changed from this account$/,
    );
    await refuses(
      calendarSync.createEvent(event("Mine"), work.id),
      "invalid",
      /^events can't be added to this calendar: it is set to read-only in Mosaic$/,
    );
  });

  test("a local event moves into a synced calendar once, and not from Trash", async () => {
    await connect();
    const personal = await calendarNamed("Personal");
    await calendarSync.setCalendar(personal.id, { enabled: true });
    const local = (await api.createPlannerEvent(event("Local"))) as PlannerEvent;
    expect(await calendarSync.moveEvent(local.id, personal.id)).toMatchObject({
      event_id: local.id,
      state: "pending_create",
      pending: true,
    });
    await refuses(calendarSync.moveEvent(local.id, personal.id), "invalid", /already belongs to a synced calendar/);
    await refuses(calendarSync.moveEvent("nothing", personal.id), "not_found");
    const other = (await api.createPlannerEvent(event("Gone"))) as PlannerEvent;
    const archived = (await api.archivePlannerEvent(other.id, other.revision)) as PlannerEvent;
    await api.trashPlannerEvent(other.id, archived.revision);
    await refuses(calendarSync.moveEvent(other.id, personal.id), "invalid", /restore the event from Trash/);
  });

  test("an edit sent with a move is saved with the move or not at all", async () => {
    await connect();
    const personal = await calendarNamed("Personal"),
      work = await calendarNamed("Work");
    await calendarSync.setCalendar(personal.id, { enabled: true });
    const local = (await api.createPlannerEvent(event("Local"))) as PlannerEvent;
    const edit = { ...event("Local, edited"), expected_revision: local.revision };
    const activities = M.plannerActivities.length;
    // A calendar that is not synced: the move is refused, and the edit with it.
    await refuses(calendarSync.moveEvent(local.id, work.id, edit), "invalid", /calendar that is being synced/);
    expect(await titled("Local")).toMatchObject({ revision: local.revision });
    expect(M.plannerActivities.length).toBe(activities);
    // An edit the planner refuses stops the move too.
    await refuses(calendarSync.moveEvent(local.id, personal.id, { ...edit, title: " " }), "invalid");
    await refuses(
      calendarSync.moveEvent(local.id, personal.id, { ...edit, expected_revision: local.revision + 7 }),
      "conflict",
    );
    expect((await calendarSync.eventInfos()).some((info) => info.event_id === local.id)).toBe(false);
    expect(M.plannerActivities.length).toBe(activities);
    // Accepted: one step, the event edited and in the calendar.
    expect(await calendarSync.moveEvent(local.id, personal.id, edit)).toMatchObject({ state: "pending_create" });
    expect(await titled("Local, edited")).toMatchObject({ id: local.id, revision: local.revision + 1 });
    expect(M.plannerActivities.slice(activities).map((activity) => activity.action)).toEqual(["updated", "moved"]);
  });

  test("a create the server refused for good is said so, and an edit tries again", async () => {
    await connect();
    const personal = await calendarNamed("Personal");
    await calendarSync.setCalendar(personal.id, { enabled: true });
    const made = await calendarSync.createEvent(event("Walk"), personal.id);
    await hook("refuse_create", { event_id: made.id });
    expect((await calendarSync.eventInfos()).find((info) => info.event_id === made.id)).toMatchObject({
      create_refused: true,
      pending: false,
      state: "pending_create",
    });
    await api.updatePlannerEvent(made.id, { ...event("Walk, later"), expected_revision: made.revision });
    expect((await calendarSync.eventInfos()).find((info) => info.event_id === made.id)).toMatchObject({
      create_refused: false,
      pending: true,
    });
    await refuses(hook("refuse_create", { event_id: "nothing" }), "not_found");
    await refuses(hook("unsendable", { event_id: "nothing", sentence: "x" }), "not_found");
    await refuses(hook("server_edits", { event_id: "nothing", title: "x" }), "not_found");
    await refuses(hook("server_adds", { calendar: "No such", count: 1 }), "not_found");
    await refuses(hook("nonsense"), "invalid");
  });
});

test("a change the service can't take waits, is counted on its account, and an edit tries again", async () => {
  const account = await connect();
  const personal = await calendarNamed("Personal");
  await calendarSync.setCalendar(personal.id, { enabled: true });
  await calendarSync.now();
  const made = await calendarSync.createEvent(event("Retreat"), personal.id);
  await hook("unsendable", { event_id: made.id, sentence: "it can't repeat this way" });
  const info = async () => (await calendarSync.eventInfos()).find((candidate) => candidate.event_id === made.id);
  expect(await info()).toMatchObject({ pending: false, create_refused: false, unsendable: "it can't repeat this way" });
  const counted = async () => (await calendarSync.overview()).accounts.find((candidate) => candidate.id === account.id);
  expect(await counted()).toMatchObject({ unsendable: 1 });
  const sent = async () =>
    (await calendarSync.log()).some((entry) => entry.action === "push_create" && entry.title.startsWith("Retreat"));
  // A pass sends nothing of it.
  await calendarSync.now();
  expect(await sent()).toBe(false);
  expect(await info()).toMatchObject({ unsendable: "it can't repeat this way" });
  // The person changes it: it waits to be sent again, and goes with the next pass.
  await api.updatePlannerEvent(made.id, { ...event("Retreat, later"), expected_revision: made.revision });
  expect(await info()).toMatchObject({ pending: true, unsendable: null });
  expect(await counted()).toMatchObject({ unsendable: 0 });
  await calendarSync.now();
  expect(await sent()).toBe(true);
});

test("a series whose times are fixed takes every change but one to its times", async () => {
  await connect();
  await calendarSync.setCalendar((await calendarNamed("Personal")).id, { enabled: true });
  await calendarSync.now();
  const dentist = await titled("Dentist");
  await refuses(hook("times_fixed", { event_id: "nothing" }), "not_found");
  await hook("times_fixed", { event_id: dentist.id });
  const info = async () => (await calendarSync.eventInfos()).find((candidate) => candidate.event_id === dentist.id);
  expect(await info()).toMatchObject({ read_only: "series_times_fixed", times_only: true, pending: false });
  const keep = {
    title: dentist.title,
    description: dentist.description,
    location: dentist.location,
    meeting_url: dentist.meeting_url,
    participants: dentist.participants,
    epic_id: dentist.epic_id,
    color: dentist.color,
    all_day: dentist.all_day,
    start_value: dentist.start_value,
    end_value: dentist.end_value,
    timezone: dentist.timezone,
    recurrence_rule: dentist.recurrence_rule,
  };
  // Its times can't change; nothing waits to be sent after the refusal.
  await refuses(
    api.updatePlannerEvent(dentist.id, {
      ...keep,
      end_value: new Date(Date.parse(dentist.end_value) + 3_600_000).toISOString(),
      expected_revision: dentist.revision,
    }),
    "invalid",
    /times and repetition of this series/,
  );
  expect(await info()).toMatchObject({ pending: false });
  // Its title can, and it waits to be sent.
  const renamed = await api.updatePlannerEvent(dentist.id, {
    ...keep,
    title: "Dentist, renamed",
    expected_revision: dentist.revision,
  });
  expect(await info()).toMatchObject({ pending: true });
  // Archiving and Trash are allowed.
  const archived = await api.archivePlannerEvent(dentist.id, renamed.revision);
  await api.trashPlannerEvent(dentist.id, archived.revision);
});

describe("Google accounts", () => {
  const client = JSON.stringify({ installed: { client_id: "test-client-id", client_secret: CLIENT_SECRET } });
  const signIn = (address = "ada@example.com") => calendarSync.signInGoogle({ name: "Ada", address, timezone: "UTC" });

  test("the client's id is kept and its secret is not", async () => {
    await refuses(calendarSync.saveGoogleClient({ file: "{}" }), "invalid", /Desktop app/);
    await refuses(calendarSync.saveGoogleClient({ file: "not json" }), "invalid");
    await refuses(calendarSync.saveGoogleClient({ clientId: "test-client-id", clientSecret: " " }), "invalid");
    expect(await calendarSync.saveGoogleClient({ file: client })).toEqual({ client_id: "test-client-id", ready: true });
    expect(JSON.stringify(M)).not.toContain(CLIENT_SECRET);
    expect(await calendarSync.forgetGoogleClient()).toEqual({ client_id: null, ready: false });
    expect(await calendarSync.saveGoogleClient({ clientId: "typed-client-id", clientSecret: CLIENT_SECRET })).toEqual({
      client_id: "typed-client-id",
      ready: true,
    });
    expect(JSON.stringify(M)).not.toContain(CLIENT_SECRET);
    expect((await calendarSync.overview()).google_client).toEqual({ client_id: "typed-client-id", ready: true });
  });

  test("signing in needs a client and an address, and completes without a browser", async () => {
    await refuses(signIn(), "invalid", /enter the OAuth client id and secret in Settings first/);
    await calendarSync.saveGoogleClient({ file: client });
    await refuses(signIn("not an address"), "invalid");
    const account = await signIn();
    expect(account).toMatchObject({ kind: "google", name: "Ada", user: "ada@example.com", status: "active" });
    expect(account.calendars.map((item) => item.name)).toEqual(["ada@example.com", "Holidays"]);
    await refuses(calendarSync.forgetGoogleClient(), "invalid", /remove that account first/);
    await refuses(calendarSync.updatePassword(account.id, "x"), "invalid", /doesn't sign in with a password/);
    // An event with attendees is read-only once it is pulled.
    await calendarSync.setCalendar(account.calendars[0].id, { enabled: true });
    const dinner = await titled("Dinner with Noor");
    expect((await calendarSync.eventInfos()).find((info) => info.event_id === dinner.id)).toMatchObject({
      read_only: "has_attendees",
      read_only_explanation: "it has attendees, and changing it could send them e-mail",
    });
  });

  test("a sign-in that waits can be cancelled, and a second one is refused meanwhile", async () => {
    await calendarSync.saveGoogleClient({ file: client });
    await hook("hold_sign_in");
    const waiting = signIn();
    const outcome = waiting.then(
      () => "connected",
      (reason: { message: string }) => reason.message,
    );
    await vi.waitFor(async () => expect((await calendarSync.overview()).signing_in).toBe(true));
    await refuses(signIn("other@example.com"), "invalid", new RegExp(SIGN_IN_WAITING));
    await calendarSync.cancelSignIn();
    expect(await outcome).toBe("the sign-in was cancelled");
    expect(await calendarSync.overview()).toMatchObject({ signing_in: false, accounts: [] });

    const second = signIn();
    await vi.waitFor(async () => expect((await calendarSync.overview()).signing_in).toBe(true));
    await hook("finish_sign_in");
    expect(await second).toMatchObject({ kind: "google" });
    await hook("hold_sign_in", { value: false });
    // Cancelling when nothing waits changes nothing.
    await calendarSync.cancelSignIn();
  });

  test("signing in again resumes an account, and removal says when Google didn't confirm", async () => {
    await calendarSync.saveGoogleClient({ file: client });
    const account = await signIn();
    await hook("account", { id: account.id, set: { status: "needs_credentials" } });
    expect(await calendarSync.reauthorize(account.id)).toMatchObject({ status: "active" });
    await hook("account", { id: account.id, set: { status_detail: "revoke-fails" } });
    expect(await calendarSync.removeAccount(account.id, false)).toEqual({ notice: ACCESS_NOT_CONFIRMED });
    await refuses(calendarSync.reauthorize(account.id), "not_found");
  });
});

describe("Outlook accounts", () => {
  const CLIENT_ID = "00000000-0000-4000-8000-00000000c1d0";
  const signIn = (name = "") => calendarSync.signInMicrosoft({ name, timezone: "UTC" });

  test("the app registration is a client id and a tenant, checked as the host checks them", async () => {
    await refuses(
      calendarSync.saveMicrosoftClient({ clientId: " ", tenant: "common" }),
      "invalid",
      /in Settings first/,
    );
    await refuses(calendarSync.saveMicrosoftClient({ clientId: "not-a-guid", tenant: "common" }), "invalid", /Entra/);
    await refuses(
      calendarSync.saveMicrosoftClient({ clientId: CLIENT_ID, tenant: "my tenant" }),
      "invalid",
      /tenant ID/,
    );
    expect(
      await calendarSync.saveMicrosoftClient({ clientId: CLIENT_ID.toUpperCase(), tenant: " Contoso.Example " }),
    ).toEqual({
      client_id: CLIENT_ID,
      tenant: "contoso.example",
      ready: true,
    });
    expect((await calendarSync.overview()).microsoft_client).toEqual({
      client_id: CLIENT_ID,
      tenant: "contoso.example",
      ready: true,
    });
    expect(await calendarSync.forgetMicrosoftClient()).toEqual({ client_id: null, tenant: null, ready: false });
  });

  test("signing in needs the registration, and Microsoft names the account", async () => {
    await refuses(signIn(), "invalid", /in Settings first/);
    await calendarSync.saveMicrosoftClient({ clientId: CLIENT_ID, tenant: "organizations" });
    const account = await signIn();
    expect(account).toMatchObject({
      kind: "microsoft",
      name: "Outlook",
      user: "ada@contoso.example",
      status: "active",
    });
    expect(account.calendars.map((item) => item.name)).toEqual(["Calendar", "Birthdays"]);
    expect(account.calendars.every((item) => !item.enabled)).toBe(true);
    await refuses(calendarSync.forgetMicrosoftClient(), "invalid", /remove that account first/);
    await refuses(calendarSync.updatePassword(account.id, "x"), "invalid", /doesn't sign in with a password/);
  });

  test("a sign-in an administrator has to approve first is refused with Microsoft's number", async () => {
    await calendarSync.saveMicrosoftClient({ clientId: CLIENT_ID, tenant: "organizations" });
    await hook("admin_approval");
    await refuses(signIn(), "invalid", /administrator has to approve this app.*AADSTS65001/);
    expect((await calendarSync.overview()).accounts).toEqual([]);
    await hook("admin_approval", { value: false });
    expect(await signIn("Work")).toMatchObject({ name: "Work" });
  });

  test("a lost sign-in is asked for again, and removal says Microsoft keeps the access", async () => {
    await calendarSync.saveMicrosoftClient({ clientId: CLIENT_ID, tenant: "common" });
    const account = await signIn();
    await hook("keychain_lost");
    await calendarSync.now(account.id);
    expect((await calendarSync.overview()).accounts[0]).toMatchObject({
      status: "needs_credentials",
      status_detail: SIGN_IN_MISSING,
      needs_client: false,
    });
    expect(await calendarSync.reauthorize(account.id)).toMatchObject({ status: "active" });
    expect(await calendarSync.removeAccount(account.id, false)).toEqual({ notice: MICROSOFT_REMOVED });
  });
});

describe("a vault that is a copy", () => {
  test("nothing syncs and nothing connects until the person chooses this copy", async () => {
    const account = await connect();
    const personal = await calendarNamed("Personal");
    await hook("vault_copy");
    const overview = await calendarSync.overview();
    expect(overview).toMatchObject({ vault_copy: true, vault_copy_message: VAULT_COPY });
    await refuses(calendarSync.now(), "invalid", /this vault is a copy/);
    await refuses(connect(), "invalid", /this vault is a copy/);
    await calendarSync.setCalendar(personal.id, { enabled: true });
    expect(await events()).toEqual([]);
    await calendarSync.adoptVault();
    expect((await calendarSync.overview()).vault_copy).toBe(false);
    expect((await calendarSync.now(account.id)).started).toEqual([account.id]);
    expect(await events()).toHaveLength(3);
  });

  test("the accounts belong to the vault they were connected in", async () => {
    await connect();
    await mockInvoke("open_vault", { path: "/mock/other" });
    expect((await calendarSync.overview()).accounts).toEqual([]);
    await mockInvoke("open_vault", { path: "/mock/vault" });
    expect((await calendarSync.overview()).accounts).toHaveLength(1);
  });
});
