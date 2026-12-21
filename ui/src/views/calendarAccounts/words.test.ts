import { afterEach, expect, test } from "vitest";
import { install } from "../../i18n";
import type { SyncAccountKind, SyncAccountView, SyncCalendarView, SyncConflictView } from "../../ipc/calendarSync";
import {
  accountStatus,
  additions,
  calendarStatus,
  calendarStatusCore,
  conflictReason,
  eventTime,
  guardAction,
  guardSentence,
  sentence,
  signInOf,
  unsendableCount,
  when,
} from "./words";

const account = (over: Partial<SyncAccountView> = {}): SyncAccountView => ({
  id: "a",
  kind: "caldav",
  name: "iCloud",
  user: "ada@example.com",
  status: "active",
  status_detail: null,
  last_sync_at: null,
  last_error: null,
  retry_at: null,
  retry_asked_by_server: false,
  person_retry_at: null,
  running: false,
  needs_client: false,
  unsendable: 0,
  calendars: [],
  ...over,
});
/** An account's state, signing in as its kind does in the host's list. */
const status = (view: SyncAccountView) => accountStatus(view, view.kind === "google" ? "browser" : "password");
const calendar = (over: Partial<SyncCalendarView> = {}): SyncCalendarView => ({
  id: "c",
  account_id: "a",
  name: "Personal",
  color: null,
  enabled: true,
  server_read_only: false,
  user_read_only: false,
  missing: false,
  last_sync_at: "2026-11-02T09:00:00Z",
  last_error: null,
  needs_confirmation: null,
  events: 1,
  cannot_read_changes: false,
  ...over,
});

test("a sentence from the core is shown as a sentence", () => {
  expect(sentence("the calendar server refused the sign-in")).toBe("The calendar server refused the sign-in.");
  expect(sentence("  Already one. ")).toBe("Already one.");
  expect(sentence("is it?")).toBe("Is it?");
  expect(sentence(" ")).toBe("");
});

test("times are written for the person, and what isn't a time is left as it is", () => {
  expect(when(null)).toBe("");
  expect(when("not a time")).toBe("not a time");
  expect(when("2026-11-02T09:00:00Z")).toMatch(/2026/);
  expect(eventTime(null)).toBe("");
  expect(eventTime("2026-11-02")).toMatch(/2026/);
  expect(eventTime("2026-11-02")).not.toMatch(/:/);
  expect(eventTime("2026-11-02T09:00:00Z")).toMatch(/:/);
});

test("an account's state is said in a few words with what to expect", () => {
  expect(status(account({ running: true }))).toEqual({ label: "Syncing…", detail: "", tone: "neutral" });
  expect(status(account({ status: "disabled" })).label).toBe("Paused");
  expect(status(account({ status: "needs_credentials" }))).toMatchObject({
    label: "Needs your password",
    detail: "The calendar server refused the sign-in. Nothing is sent until you reconnect.",
    tone: "warning",
  });
  expect(
    status(account({ status: "needs_credentials", kind: "google", status_detail: "the sign-in has ended" })),
  ).toMatchObject({ label: "Needs you to sign in again", detail: "The sign-in has ended." });
  expect(status(account({ status: "needs_setup", status_detail: "enable the CalDAV API" }))).toMatchObject({
    label: "Waiting for setup",
    detail: "Enable the CalDAV API. Mosaic tries again by itself.",
  });
  expect(
    status(account({ status: "needs_setup", status_detail: null, retry_at: "2026-11-02T09:00:00Z" })).detail,
  ).toMatch(/^Mosaic tries again by itself at .*2026.*; Try now tries at once\.$/);
  expect(status(account({ last_error: "no answer" }))).toMatchObject({
    label: "Last sync failed",
    detail: "No answer.",
    tone: "error",
  });
  expect(status(account({ last_error: "no answer", retry_at: "2026-11-02T09:00:00Z" })).detail).toMatch(
    /^No answer\. Mosaic tries again by itself at .*; Sync now tries at once\.$/,
  );
  // A wait the server asked for is the one "Sync now" does not cut short, and the card says so.
  const asked = { retry_at: "2026-11-02T09:00:00Z", retry_asked_by_server: true };
  expect(
    status(account({ last_error: "the calendar server is busy and asked Mosaic to wait", ...asked })).detail,
  ).toMatch(
    /^The calendar server is busy and asked Mosaic to wait\. The server asked Mosaic to wait: it tries again at .*, and Sync now does not try sooner\.$/,
  );
  expect(status(account({ status: "needs_setup", status_detail: "enable it", ...asked })).detail).toMatch(
    /^Enable it\. The server asked Mosaic to wait: it tries again at .*, and Try now does not try sooner\.$/,
  );
  // The server said it is busy without saying how long: "Sync now" waits a minute after that.
  const busy = { last_error: "the calendar server is busy", retry_at: "2026-11-02T09:04:00.000Z" };
  expect(status(account({ ...busy, person_retry_at: "2026-11-02T09:01:00.000Z" })).detail).toMatch(
    /^The calendar server is busy\. Mosaic tries again by itself at .*; Sync now tries from .*, a minute after the server said it was busy\.$/,
  );
  expect(status(account({ ...busy, person_retry_at: busy.retry_at })).detail).toMatch(
    /^The calendar server is busy\. Mosaic tries again by itself at .*, and Sync now does not try sooner\.$/,
  );
  expect(status(account({ last_sync_at: "2026-11-02T09:00:00Z" })).label).toBe("Up to date");
  expect(status(account())).toMatchObject({ label: "Not synced yet" });
});

afterEach(() => install({ language: "en" }));

/** Another language, here with no translations: English text, but the core's sentences apart. */
const otherLanguage = () => install({ language: "fr", translate: () => undefined });

test("in another language the core's sentence is kept apart, in English, under the sentence for its kind", () => {
  for (const view of [account({ status: "needs_credentials", status_detail: "the sign-in has ended" }), account()])
    expect(status(view).core).toBeUndefined();
  otherLanguage();
  expect(status(account({ status: "needs_credentials", status_detail: "the sign-in has ended" }))).toEqual({
    label: "Needs your password",
    detail: "The calendar server refused the sign-in. Nothing is sent until you reconnect.",
    core: "The sign-in has ended.",
    tone: "warning",
  });
  expect(status(account({ status: "needs_credentials" }))).toEqual({
    label: "Needs your password",
    detail: "The calendar server refused the sign-in. Nothing is sent until you reconnect.",
    tone: "warning",
  });
  expect(status(account({ status: "needs_setup", status_detail: "enable the CalDAV API" }))).toEqual({
    label: "Waiting for setup",
    detail: "Something outside Mosaic has to be set up before this account can sync. Mosaic tries again by itself.",
    core: "Enable the CalDAV API.",
    tone: "warning",
  });
  expect(status(account({ status: "needs_setup", status_detail: null }))).toEqual({
    label: "Waiting for setup",
    detail: "Mosaic tries again by itself.",
    tone: "warning",
  });
  expect(status(account({ last_error: "no answer" }))).toEqual({
    label: "Last sync failed",
    detail: "",
    core: "No answer.",
    tone: "error",
  });
  expect(status(account({ last_error: "no answer", retry_at: "2026-11-02T09:00:00Z" })).detail).toMatch(
    /^Mosaic tries again by itself at .*; Sync now tries at once\.$/,
  );
});

test("a calendar's failed sync keeps the core's words in English apart, in another language only", () => {
  const failed = calendar({ last_error: "no answer" });
  expect(calendarStatusCore(failed)).toBe("");
  otherLanguage();
  expect([calendarStatus(failed), calendarStatusCore(failed)]).toEqual(["The last sync failed.", "No answer."]);
  // Only where the failure is what the status says.
  for (const over of [{ enabled: false }, { missing: true }, { cannot_read_changes: true }, { last_error: null }])
    expect(calendarStatusCore(calendar({ last_error: "no answer", ...over }))).toBe("");
  const trip = { direction: "pull" as const, deletions: 1, total: 3, at: "", titles: [] };
  expect(calendarStatusCore(calendar({ last_error: "no answer", needs_confirmation: trip }))).toBe("");
});

test("how an account signs in comes from its kind in the host's list", () => {
  const kind = (id: string, sign_in: SyncAccountKind["sign_in"]): SyncAccountKind => ({
    id,
    name: id,
    description: "",
    sign_in,
    presets: [],
  });
  const kinds = [kind("caldav", "password"), kind("other", "browser")];
  expect(signInOf(kinds, { kind: "other" })).toBe("browser");
  expect(signInOf(kinds, { kind: "caldav" })).toBe("password");
  // A kind the list doesn't name reads as this version always has.
  expect(signInOf([], { kind: "google" })).toBe("browser");
  expect(signInOf([], { kind: "caldav" })).toBe("password");
  expect(signInOf([], { kind: "unknown" })).toBe("password");
  // A browser sign-in that ended asks to sign in again, whatever the kind is called.
  expect(accountStatus(account({ status: "needs_credentials", kind: "other" }), "browser").label).toBe(
    "Needs you to sign in again",
  );
});

test("changes an account's service can't take are counted on its card", () => {
  expect(unsendableCount(account(), "iCloud")).toBe("");
  expect(unsendableCount(account({ unsendable: 1 }), "iCloud")).toBe(
    "1 change iCloud can't take was not sent. Open the event to see why; changing it tries again.",
  );
  expect(unsendableCount(account({ unsendable: 3 }), "Google")).toBe(
    "3 changes Google can't take were not sent. Open the event to see why; changing it tries again.",
  );
});

test("an account whose calendar waits for a decision is not called up to date", () => {
  const trip = { direction: "pull" as const, deletions: 3, total: 3, at: "", titles: [] };
  const synced = { last_sync_at: "2026-11-02T09:00:00Z" };
  expect(status(account({ ...synced, calendars: [calendar({ needs_confirmation: trip })] }))).toMatchObject({
    label: "Waiting for you",
    tone: "warning",
  });
  expect(status(account({ ...synced, calendars: [calendar({ cannot_read_changes: true })] })).label).toBe(
    "Waiting for you",
  );
  // A calendar that is switched off, or gone from the account, asks nothing.
  expect(
    status(
      account({
        ...synced,
        calendars: [
          calendar({ enabled: false, needs_confirmation: trip }),
          calendar({ missing: true, cannot_read_changes: true }),
        ],
      }),
    ).label,
  ).toBe("Up to date");
  // What stops the whole account is said first.
  expect(
    status(account({ status: "needs_credentials", calendars: [calendar({ needs_confirmation: trip })] })).label,
  ).toBe("Needs your password");
});

test("a calendar's state is one sentence, the most pressing first", () => {
  const trip = { direction: "pull" as const, deletions: 3, total: 3, at: "", titles: [] };
  expect(calendarStatus(calendar({ missing: true, needs_confirmation: trip }))).toMatch(/no longer has this calendar/);
  expect(calendarStatus(calendar({ enabled: false, last_error: "x" }))).toBe("Not synced.");
  expect(calendarStatus(calendar({ needs_confirmation: trip, cannot_read_changes: true }))).toMatch(/Waiting for you/);
  expect(calendarStatus(calendar({ cannot_read_changes: true, last_error: "x" }))).toMatch(/won't say what changed/);
  expect(calendarStatus(calendar({ last_error: "no answer" }))).toBe("Last sync failed: No answer.");
  expect(calendarStatus(calendar({ last_sync_at: null }))).toBe("Waiting for its first sync.");
  expect(calendarStatus(calendar())).toMatch(/^1 event · synced /);
  expect(calendarStatus(calendar({ events: 2 }))).toMatch(/^2 events · synced /);
});

test("held deletions say how many, of which calendar, and in which direction", () => {
  const pull = { direction: "pull" as const, deletions: 1, total: 3, at: "", titles: [] },
    push = { direction: "push" as const, deletions: 12, total: 40, at: "", titles: [] };
  expect(guardSentence(pull, "Work")).toBe(
    "The calendar account no longer has 1 of the 3 events in “Work”. Syncing would move them to Mosaic's Trash.",
  );
  expect(guardSentence(push, "Work")).toBe(
    "12 of the 40 events in “Work” are in Mosaic's Trash. Syncing would delete them from the calendar account.",
  );
  expect(guardAction(pull)).toBe("Move 1 event to Trash");
  expect(guardAction(push)).toBe("Delete 12 events from the account");
});

test("each kind of replaced version has its reason, and a first pass its count", () => {
  const reason = (kind: string) => conflictReason({ kind } as SyncConflictView);
  expect(reason("both_changed")).toMatch(/changed in Mosaic and in the calendar account/);
  expect(reason("local_deleted_remote_changed")).toMatch(/came back/);
  expect(reason("read_only_local_change")).toMatch(/can't be changed from Mosaic/);
  expect(reason("server_rewrote")).toMatch(/stored something other than what Mosaic sent/);
  expect(additions(0)).toBe("Nothing would be added: Mosaic already has its events.");
  expect(additions(1)).toBe("1 event would be added to Mosaic.");
  expect(additions(4)).toBe("4 events would be added to Mosaic.");
});
