// The mock's calendar accounts (two-way sync): calendar servers that exist only here, and passes
// that follow the core's rules as far as the UI shows them: nothing is imported until a calendar is
// switched on, a calendar's first pass only pulls, many deletions wait for the person, an edit made
// on both sides is kept as a conflict, and a read-only event refuses changes. No password, client
// secret or token is ever kept: the mock looks at them once, as the host does, and drops them.

import type { CreatePlannerEvent, PlannerEvent } from "../types";
import type {
  ReadOnlyReason,
  SyncAccountKind,
  SyncAccountView,
  SyncCalendarView,
  SyncChange,
  SyncEventView,
  SyncReport,
} from "../bindings";
import { M, type MockRemoteEvent, type MockSyncAccount, type MockSyncCalendar, type MockSyncLink } from "./state";
import { err } from "./files";
import { emit } from "./events";
import { eventFields, nextPlannerId, plannerChanged, plannerNow } from "./planner";

/** The core's sentence for a vault that is a copy (`planner::VAULT_COPY`). */
export const VAULT_COPY =
  "this vault is a copy of the one its calendar accounts were connected in (restored from a backup, or duplicated); calendars are not synced here until you choose to sync from this copy";
/** The core's answer to a confirmation of deletions that are no longer the ones waiting (`planner::GUARD_CHANGED`). */
export const GUARD_CHANGED =
  "the deletions waiting for this calendar changed since they were shown; nothing was deleted, look at them again";
/** The core's sentences for an account whose secret is not in the Keychain (`caldav::PASSWORD_MISSING`, `google::SIGN_IN_MISSING`, `google::CLIENT_MISSING`). */
export const PASSWORD_MISSING = "this calendar account's password is not in this Mac's Keychain; enter it again";
export const SIGN_IN_MISSING = "this calendar account's sign-in is not in this Mac's Keychain; sign in again";
export const CLIENT_MISSING =
  "the Google sign-in client this account signed in with is not in this Mac's Keychain; set the client up again, then sign in again";
/** The host's sentence for a request that would overlap a running pass of the same account (`service::BUSY`). */
export const BUSY = "this account is syncing right now; try again in a moment";
export const SIGN_IN_WAITING = "a sign-in is already waiting in the browser; finish it or cancel it first";
/** The core's notice for a removed Outlook account (`microsoft::REMOVED`). */
export const MICROSOFT_REMOVED =
  "Mosaic forgot its sign-in. Microsoft has no way for an app to end its own access; to remove it, use your Microsoft account's privacy page (personal accounts) or My Apps (work or school)";
export const ACCESS_NOT_CONFIRMED =
  "The account was removed from Mosaic, but Google didn't confirm that Mosaic's access ended. You can remove Mosaic's access in your Google account, under Security, in the list of third-party apps with access.";

/** `ReadOnlyReason::explanation` in the core. */
const EXPLANATIONS: Record<ReadOnlyReason, string> = {
  calendar_read_only_on_server: "its calendar can't be changed from this account",
  calendar_read_only_in_mosaic: "its calendar is set to read-only in Mosaic",
  organizer_is_someone_else: "someone else organizes it",
  has_attendees: "it has attendees, and changing it could send them e-mail",
  organized_with_attendees: "it has attendees, and changing it could send them e-mail",
  unsupported_recurrence_dates: "it repeats in a way Mosaic can't edit safely",
  unsupported_exclusion_rule: "it repeats in a way Mosaic can't edit safely",
  unsupported_recurrence: "it repeats in a way Mosaic can't edit safely",
  this_and_future_override: "it repeats in a way Mosaic can't edit safely",
  override_without_occurrence: "it repeats in a way Mosaic can't edit safely",
  unknown_timezone: "it uses a time zone Mosaic couldn't identify",
  multiple_events_in_resource: "it is stored together with other events on the server",
  detached_occurrence: "it is stored together with other events on the server",
  cancelled: "it is cancelled",
  malformed: "Mosaic couldn't read it completely",
  unreadable: "Mosaic couldn't read it completely",
  conditional_writes_refused: "its calendar server doesn't accept the safe kind of change Mosaic makes",
  series_times_fixed:
    "it has changed or skipped occurrences, and its calendar service would drop them if its times changed",
};

/** `ReadOnlyReason::blocks_everything` in the core: false for the one partial lock. */
function blocksEverything(reason: ReadOnlyReason) {
  return reason !== "series_times_fixed";
}

/** The kinds of account, as `views::kinds` in the host lists them. */
export const SYNC_KINDS: SyncAccountKind[] = [
  {
    id: "caldav",
    name: "CalDAV",
    description: "iCloud, Fastmail, Nextcloud and other CalDAV servers",
    sign_in: "password",
    presets: [
      {
        id: "icloud",
        name: "iCloud",
        server: "https://caldav.icloud.com",
        user_hint: "Your Apple Account e-mail address",
        password_hint:
          "An app-specific password, made at account.apple.com under Sign-In and Security. Not your Apple Account password.",
      },
      {
        id: "fastmail",
        name: "Fastmail",
        server: "https://caldav.fastmail.com",
        user_hint: "Your Fastmail address",
        password_hint:
          "An app password, made in Fastmail's settings under Privacy & Security. Not your Fastmail password.",
      },
      {
        id: "nextcloud",
        name: "Nextcloud",
        server: "",
        user_hint: "Your Nextcloud user name",
        password_hint:
          'An app password, made in Nextcloud under Personal settings, Security. The server address is the "Primary CalDAV address" in the Calendar\'s settings.',
      },
      {
        id: "other",
        name: "Other server",
        server: "",
        user_hint: "The user name of the calendar account",
        password_hint: "An app password if the service offers one.",
      },
    ],
  },
  {
    id: "google",
    name: "Google",
    description: "Google Calendar, signed in in your browser with an OAuth client of your own",
    sign_in: "browser",
    presets: [],
  },
  {
    id: "microsoft",
    name: "Outlook / Microsoft 365",
    description:
      "Outlook.com and Microsoft 365 calendars, signed in in your browser with an app registration of your own",
    sign_in: "browser",
    presets: [],
  },
];

const newId = (prefix: string) => `${prefix}-${M.sync.nextId++}`;
const day = (offset: number) => new Date(Date.now() + offset * 86400000).toISOString().slice(0, 10);

function remote(title: string, offset: number, hours: [number, number] | null, readOnly: ReadOnlyReason | null = null) {
  const pad = (hour: number) => String(hour).padStart(2, "0");
  return {
    uid: newId("remote"),
    title,
    start: hours ? `${day(offset)}T${pad(hours[0])}:00:00Z` : day(offset),
    end: hours ? `${day(offset)}T${pad(hours[1])}:00:00Z` : day(offset + 1),
    all_day: !hours,
    read_only: readOnly,
  } satisfies MockRemoteEvent;
}

function serverCalendar(
  account: string,
  name: string,
  color: string,
  events: MockRemoteEvent[],
  serverReadOnly = false,
): MockSyncCalendar {
  return {
    id: newId("synced-calendar"),
    account_id: account,
    name,
    color,
    enabled: false,
    server_read_only: serverReadOnly,
    user_read_only: false,
    missing: false,
    last_sync_at: null,
    last_error: null,
    needs_confirmation: null,
    events: 0,
    cannot_read_changes: false,
    remote: events,
    held: [],
    approved: [],
  };
}

/** What the mock's server holds for a new account: nothing of it is in Mosaic until a calendar is on. */
export function mockSyncConnect(kind: "caldav" | "google" | "microsoft", name: string, user: string): MockSyncAccount {
  const id = newId("sync-account");
  const calendars =
    kind === "microsoft"
      ? [
          serverCalendar(id, "Calendar", "#4f8fdc", [
            remote("Dentist", 1, [9, 10]),
            remote("Team sync", 2, [14, 15], "organizer_is_someone_else"),
          ]),
          serverCalendar(id, "Birthdays", "#3f9b6b", [remote("Sam's birthday", 9, null)], true),
        ]
      : kind === "google"
        ? [
            serverCalendar(id, user, "#4f8fdc", [
              remote("Dentist", 1, [9, 10]),
              remote("Dinner with Noor", 3, [18, 20], "has_attendees"),
            ]),
            serverCalendar(id, "Holidays", "#3f9b6b", [remote("Public holiday", 9, null)], true),
          ]
        : [
            serverCalendar(id, "Personal", "#4f8fdc", [
              remote("Dentist", 1, [9, 10]),
              remote("Lunch with Sam", 2, [12, 13]),
              remote("Trip to Lisbon", 5, null),
            ]),
            serverCalendar(id, "Work", "#c2763a", [
              remote("Sprint planning", 1, [14, 15], "organizer_is_someone_else"),
              remote("Focus block", 3, [8, 10]),
            ]),
            serverCalendar(id, "Holidays", "#3f9b6b", [remote("Public holiday", 9, null)], true),
          ];
  const account: MockSyncAccount = {
    id,
    kind,
    name: name.trim() || user,
    user,
    status: "active",
    status_detail: null,
    last_sync_at: null,
    last_error: null,
    retry_at: null,
    retry_asked_by_server: false,
    person_retry_at: null,
    calendars,
    secret: true,
    running: false,
    again: false,
    person: false,
  };
  M.sync.accounts.push(account);
  return account;
}

export function syncAccount(id: unknown): MockSyncAccount {
  const account = M.sync.accounts.find((item) => item.id === id);
  if (!account) throw err("not_found", `not found: calendar account ${String(id)}`);
  return account;
}

export function syncCalendar(id: unknown): MockSyncCalendar {
  const calendar = M.sync.accounts.flatMap((account) => account.calendars).find((item) => item.id === id);
  if (!calendar) throw err("not_found", `not found: synced calendar/${String(id)}`);
  return calendar;
}

const eventOf = (link: MockSyncLink) => M.plannerEvents.find((event) => event.id === link.event_id);

export function calendarView(calendar: MockSyncCalendar): SyncCalendarView {
  const { remote: _remote, held: _held, approved: _approved, ...view } = calendar;
  return structuredClone({
    ...view,
    events: M.sync.links.filter(
      (link) => link.calendar_id === calendar.id && link.state !== "gone" && !eventOf(link)?.trashed_at,
    ).length,
  });
}

/** Whether a Microsoft sign-in can start: the app registration's client id and tenant are set. */
export const microsoftClientReady = () => !!M.syncMicrosoftClient;

/** Whether a Google sign-in can start: the client's id is known and its secret is "in the Keychain". */
export const googleClientReady = () => !!M.syncGoogleClient && M.syncGoogleClientSecret;

export function accountView(account: MockSyncAccount): SyncAccountView {
  const { calendars, secret: _secret, again: _again, ...rest } = account;
  return {
    ...structuredClone(rest),
    // Asked only of an account that waits to be signed in again, as in the host.
    needs_client: account.kind === "google" && account.status === "needs_credentials" && !googleClientReady(),
    unsendable: M.sync.links.filter((link) => link.account_id === account.id && link.unsendable !== null).length,
    calendars: calendars.map(calendarView),
  };
}

/** Whether the account's secrets (and a Google account's client) are in the Keychain. */
function secretThere(account: MockSyncAccount): boolean {
  return account.secret && !(account.kind === "google" && !googleClientReady());
}

/**
 * What a pass does when the account's secret is not in the Keychain: the account waits for
 * credentials with the core's sentence, nothing is asked of the server, and no failure or wait
 * is recorded. A dry run (`record` false) records nothing. `true`: the pass does not run.
 */
function withoutSecret(account: MockSyncAccount, record: boolean): boolean {
  if (secretThere(account)) return false;
  const clientGone = account.kind === "google" && !googleClientReady();
  if (record && (account.status === "active" || account.status === "needs_setup"))
    Object.assign(account, {
      status: "needs_credentials",
      status_detail: account.kind === "caldav" ? PASSWORD_MISSING : clientGone ? CLIENT_MISSING : SIGN_IN_MISSING,
    });
  return true;
}

/** `engine::waits_for_missing_secret`: waits for credentials only because a secret was missing. */
function waitsForMissingSecret(account: MockSyncAccount): boolean {
  return (
    account.status === "needs_credentials" &&
    [PASSWORD_MISSING, SIGN_IN_MISSING, CLIENT_MISSING].includes(account.status_detail ?? "")
  );
}

function readOnly(link: MockSyncLink): ReadOnlyReason | null {
  const calendar = syncCalendar(link.calendar_id);
  return (
    link.read_only ??
    (calendar.server_read_only
      ? "calendar_read_only_on_server"
      : calendar.user_read_only
        ? "calendar_read_only_in_mosaic"
        : null)
  );
}

export function eventView(link: MockSyncLink): SyncEventView {
  const reason = readOnly(link);
  return {
    event_id: link.event_id,
    calendar_id: link.calendar_id,
    account_id: link.account_id,
    state: link.state,
    read_only: reason,
    read_only_explanation: reason ? EXPLANATIONS[reason] : null,
    times_only: reason !== null && !blocksEverything(reason),
    pending: link.pending && link.unsendable === null,
    create_refused: link.create_refused && link.unsendable === null,
    unsendable: link.unsendable,
  };
}

function log(
  calendar: MockSyncCalendar,
  action: string,
  result: string,
  title: string,
  event: PlannerEvent | undefined,
  detail: string | null = null,
) {
  M.sync.log.push({
    id: M.sync.nextId++,
    at: plannerNow(),
    account_id: calendar.account_id,
    calendar_id: calendar.id,
    event_id: event?.id ?? null,
    title,
    event_time: event?.start_value ?? null,
    action,
    result,
    detail,
  });
}

/** `deletion_guard_trips` in the core's engine. */
const guardTrips = (deletions: number, total: number) =>
  (deletions > 10 && deletions * 100 > total * 20) || (total >= 3 && deletions >= total);

function input(item: MockRemoteEvent): CreatePlannerEvent {
  return {
    title: item.title,
    description: "",
    location: "",
    meeting_url: null,
    participants: [],
    epic_id: null,
    color: null,
    all_day: item.all_day,
    start_value: item.start,
    end_value: item.end,
    timezone: "UTC",
    recurrence_rule: null,
  };
}

function pulled(calendar: MockSyncCalendar, item: MockRemoteEvent): PlannerEvent {
  const at = plannerNow();
  const event: PlannerEvent = {
    ...eventFields(input(item)),
    id: nextPlannerId("event"),
    series_id: null,
    revision: 1,
    created_at: at,
    updated_at: at,
    archived_at: null,
    trashed_at: null,
  };
  M.plannerEvents.push(event);
  M.sync.links.push({
    event_id: event.id,
    calendar_id: calendar.id,
    account_id: calendar.account_id,
    uid: item.uid,
    state: "synced",
    read_only: item.read_only,
    pending: false,
    create_refused: false,
    unsendable: null,
    seen: JSON.stringify(item),
  });
  return event;
}

const pushed = (event: PlannerEvent, link: MockSyncLink): MockRemoteEvent => ({
  uid: link.uid,
  title: event.title,
  start: event.start_value,
  end: event.end_value,
  all_day: event.all_day,
  read_only: link.read_only,
});

/** What switching a calendar on would bring in: the server's events that Mosaic doesn't have. */
function additions(calendar: MockSyncCalendar): SyncChange[] {
  return calendar.remote
    .filter((item) => !M.sync.links.some((link) => link.calendar_id === calendar.id && link.uid === item.uid))
    .map((item) => ({
      action: "pull_create",
      title: item.title,
      event_id: null,
      event_time: item.start,
      conflict: null,
      duplicate_of: null,
    }));
}

/** A dry run, like `SyncEngine::preview`: of the named calendars, or of those that are on. */
export function mockSyncPreview(account: MockSyncAccount, calendarIds: string[]): SyncReport {
  for (const id of calendarIds)
    if (!account.calendars.some((calendar) => calendar.id === id)) throw err("not_found", `not found: calendar ${id}`);
  // Not while a pass of the account runs, as in the host.
  if (account.running) throw err("invalid", BUSY);
  if (account.status === "disabled" || account.status === "needs_credentials")
    return { account_id: account.id, dry_run: true, outcome: { kind: account.status }, calendars: [] };
  if (M.sync.vaultCopy)
    return { account_id: account.id, dry_run: true, outcome: { kind: "vault_copy" }, calendars: [] };
  if (withoutSecret(account, false))
    return {
      account_id: account.id,
      dry_run: true,
      outcome: { kind: "needs_credentials" },
      calendars: [],
    };
  return {
    account_id: account.id,
    dry_run: true,
    outcome: { kind: "completed" },
    calendars: account.calendars
      .filter((calendar) => (calendarIds.length ? calendarIds.includes(calendar.id) : calendar.enabled))
      .map((calendar) => ({
        calendar_id: calendar.id,
        name: calendar.name,
        changes: additions(calendar),
        needs_confirmation: null,
        error: null,
      })),
  };
}

/** One pass of an account, and the one more the app runs right after a calendar's first. */
export function mockSyncPass(account: MockSyncAccount) {
  // Whose pass this is: "Sync now" is one pass for the person, however often it was chosen.
  const person = account.person;
  account.person = false;
  // Like the engine: an account that waited only for a missing secret syncs again once it is back.
  if (!M.sync.vaultCopy && waitsForMissingSecret(account) && secretThere(account))
    Object.assign(account, {
      status: "active",
      status_detail: null,
      retry_at: null,
      retry_asked_by_server: false,
      person_retry_at: null,
      last_error: null,
    });
  if (M.sync.vaultCopy || account.status === "disabled" || account.status === "needs_credentials") return;
  // Like the engine: Mosaic's own wait after a failed pass is for passes nobody asked for; a
  // wait the server asked for holds whoever asks, and a person's pass waits a minute after the
  // server said it is busy (`person_retry_at`).
  const until = (value: string | null) => !!value && Date.parse(value) > Date.now();
  const waits = until(account.retry_at);
  if (waits && !(person && !account.retry_asked_by_server)) return;
  if (person && until(account.person_retry_at)) return;
  if (withoutSecret(account, true)) return;
  const at = plannerNow();
  let changed = false,
    first = false;
  for (const calendar of account.calendars) {
    if (!calendar.enabled || calendar.missing) continue;
    const wasFirst = calendar.last_sync_at === null,
      links = M.sync.links.filter((link) => link.calendar_id === calendar.id),
      synced = links.filter((link) => link.state === "synced"),
      gone = synced.filter((link) => !calendar.remote.some((item) => item.uid === link.uid));
    if (guardTrips(gone.length, synced.length) && !gone.every((link) => calendar.approved.includes(link.event_id))) {
      // Nothing of this calendar's pull is applied, and nothing is pushed for it either. Every
      // pass that holds deletions back makes a new report, with a time of its own.
      const before = calendar.needs_confirmation?.at;
      calendar.needs_confirmation = {
        direction: "pull",
        deletions: gone.length,
        total: synced.length,
        at: before && before >= at ? new Date(Date.parse(before) + 1).toISOString() : at,
        titles: gone.slice(0, 20).map((link) => eventOf(link)?.title ?? ""),
      };
      calendar.held = gone.map((link) => link.event_id);
      log(calendar, "guard", "held", calendar.name, undefined, `${gone.length} of ${synced.length} events`);
      continue;
    }
    for (const link of gone) {
      const event = eventOf(link);
      if (event && !event.trashed_at) {
        event.archived_at ??= at;
        event.trashed_at = at;
        event.revision++;
        event.updated_at = at;
        log(calendar, "pull_delete", "ok", event.title, event);
      }
      link.state = "gone";
      link.pending = false;
      link.unsendable = null;
      changed = true;
    }
    for (const item of calendar.remote) {
      const link = links.find((candidate) => candidate.uid === item.uid);
      if (!link) {
        pulled(calendar, item);
        changed = true;
        continue;
      }
      const event = eventOf(link),
        seen = JSON.stringify(item);
      if (!event || link.state !== "synced" || link.seen === seen) continue;
      if (link.pending) {
        // Changed on both sides: the server's version is shown, Mosaic's is kept to restore.
        M.sync.conflicts.push({
          id: M.sync.nextId++,
          occurred_at: at,
          account_id: account.id,
          calendar_id: calendar.id,
          event_id: event.id,
          title: item.title,
          kind: "both_changed",
          local_title: event.title,
          local_start: event.start_value,
          local_end: event.end_value,
          local_all_day: event.all_day,
          local_deleted: !!event.trashed_at,
          resolved_at: null,
          resolution: null,
        });
        log(calendar, "conflict", "conflict", item.title, event);
        link.pending = false;
        link.unsendable = null;
      } else log(calendar, "pull_update", "ok", item.title, event);
      Object.assign(event, eventFields(input(item)), { revision: event.revision + 1, updated_at: at });
      link.read_only = item.read_only;
      link.seen = seen;
      changed = true;
    }
    if (!wasFirst && !calendar.server_read_only && !calendar.user_read_only)
      // A change the service can't take waits for the next change (the core's marker).
      for (const link of links.filter((candidate) => candidate.pending && candidate.unsendable === null)) {
        const event = eventOf(link);
        if (!event) continue;
        const index = calendar.remote.findIndex((item) => item.uid === link.uid);
        if (event.trashed_at) {
          if (index >= 0) calendar.remote.splice(index, 1);
          link.state = "gone";
          log(calendar, "push_delete", "ok", event.title, event);
        } else {
          const item = pushed(event, link);
          if (index >= 0) calendar.remote[index] = item;
          else calendar.remote.push(item);
          log(calendar, link.state === "pending_create" ? "push_create" : "push_update", "ok", event.title, event);
          link.state = "synced";
          link.seen = JSON.stringify(item);
        }
        link.pending = false;
      }
    calendar.last_sync_at = at;
    calendar.last_error = null;
    calendar.needs_confirmation = null;
    calendar.held = [];
    calendar.approved = [];
    first ||= wasFirst;
  }
  account.last_sync_at = at;
  account.last_error = null;
  account.retry_at = null;
  account.retry_asked_by_server = false;
  account.person_retry_at = null;
  if (account.status === "needs_setup") {
    account.status = "active";
    account.status_detail = null;
  }
  if (changed) plannerChanged([]);
  if (first && M.sync.links.some((link) => link.account_id === account.id && link.pending && link.unsendable === null))
    mockSyncPass(account);
}

/** Something about the accounts changed: the views ask for the overview again. */
export const syncChanged = () => emit("calendar-sync-changed", {});

/**
 * Asks for a pass of an account, as the host's scheduler does: one pass of an account at a time,
 * and a request while one runs becomes one more pass after it, however many requests there were.
 * Passes run at once unless the test hook `hold_pass` keeps them open until `finish_pass`.
 * `by`: "person" for "Sync now", whose pass (this one, or the one after the running one) does
 * not wait for the time Mosaic set itself after a failed pass.
 */
export function mockSyncRequest(
  account: MockSyncAccount,
  by: "schedule" | "person" = "schedule",
): "started" | "queued" {
  if (by === "person") account.person = true;
  if (account.running) {
    account.again = true;
    return "queued";
  }
  if (M.syncHoldPass) account.running = true;
  else mockSyncPass(account);
  return "started";
}

/** Ends the held pass of an account: it does its work now, and the one more that was asked for starts. */
function finishPass(account: MockSyncAccount) {
  if (!account.running) return;
  account.running = false;
  mockSyncPass(account);
  if (!account.again) return;
  account.again = false;
  mockSyncRequest(account);
}

/** Refuses what must not overlap a pass of the account, with the host's sentence. */
export function mockSyncFree(account: MockSyncAccount) {
  if (account.running) throw err("invalid", BUSY);
}

/**
 * Refuses a change to a read-only synced event with the core's sentence, as the planner's
 * `ensure_writable` does. It changes nothing: the planner asks it after its own checks (the
 * input, the revision, "this is one occurrence of a series") and before it writes. `times`: the
 * change moves the series' start, end, all-day flag, zone or repeat rule, or is "this and
 * following" (`ensure_times_writable`), which a series whose times are fixed refuses too.
 */
export function mockSyncEditable(eventId: string, times = false) {
  const link = M.sync.links.find((candidate) => candidate.event_id === eventId),
    reason = link && readOnly(link);
  if (!reason) return;
  if (blocksEverything(reason)) throw err("invalid", `this event is read-only in Mosaic: ${EXPLANATIONS[reason]}`);
  if (times)
    throw err("invalid", `the times and repetition of this series can't be changed in Mosaic: ${EXPLANATIONS[reason]}`);
}

/**
 * An event was changed in Mosaic: a synced one now waits to be sent, as the core's triggers queue
 * it when its row is written. Nothing of a read-only event is ever sent.
 */
export function mockSyncEdited(eventId: string) {
  const link = M.sync.links.find((candidate) => candidate.event_id === eventId);
  const reason = link && readOnly(link);
  if (!link || (reason && blocksEverything(reason))) return;
  // Deleted on both sides and brought back: it is created on the server again.
  if (link.state === "gone") link.state = "pending_create";
  link.pending = true;
  link.create_refused = false;
  // A change the service couldn't take is tried again after the next change.
  link.unsendable = null;
}

/** Puts an event into a synced calendar, as `sync_create_event_in_calendar` and the move do. */
export function mockSyncLink(event: PlannerEvent, calendar: MockSyncCalendar): MockSyncLink {
  const link: MockSyncLink = {
    event_id: event.id,
    calendar_id: calendar.id,
    account_id: calendar.account_id,
    uid: `mosaic-${event.id}@local`,
    state: "pending_create",
    read_only: null,
    pending: true,
    create_refused: false,
    unsendable: null,
    seen: null,
  };
  M.sync.links.push(link);
  return link;
}

/** Why no event can be put into `calendar`, as the planner says it; nothing when it can. */
export function mockSyncWritable(calendar: MockSyncCalendar) {
  const reason = calendar.server_read_only
    ? "calendar_read_only_on_server"
    : calendar.user_read_only
      ? "calendar_read_only_in_mosaic"
      : null;
  if (reason)
    throw err(
      "invalid",
      `events can't be added to this calendar: ${EXPLANATIONS[reason].replace("its calendar", "it")}`,
    );
  if (!calendar.enabled || calendar.missing)
    throw err("invalid", "events can only be added to a calendar that is being synced");
}

/**
 * Test and demo hook (`mockInvoke("mock_calendar_sync", …)`): plays what happens outside Mosaic.
 * `server_removes`: the server loses `count` events of a calendar (`server_puts_back`: those it
 * lost come back). `server_edits`: the server's
 * copy of an event gets another title. `refuse_create`: the server refused a new event for good.
 * `unsendable`: the service can't take the event's queued change (`sentence` says why).
 * `times_fixed`: the server reads the event as a series whose times can't change
 * (`series_times_fixed`).
 * `account` / `calendar`: sets fields of one (a status, a retry time, a flag). `keychain_lost`: no
 * secret is in the Keychain any more (the vault on another Mac). `hold_pass`: passes that are
 * asked for from now on stay running; `finish_pass`: the running ones end (and one more starts
 * where one was asked for meanwhile). `vault_copy`, `hold_sign_in`, `finish_sign_in`: as named.
 * `admin_approval`: Microsoft sign-ins are refused, as until an administrator approves the app.
 */
/** What `server_removes` took from each calendar's server, for `server_puts_back`. Held by the
 *  calendar itself, so a reset mock (whose new calendars may reuse ids) starts with none. */
const lost = new WeakMap<MockSyncCalendar, MockRemoteEvent[]>();

export function mockCalendarSync(a: Record<string, unknown>): unknown {
  const calendarNamed = (name: unknown) => {
    const found = M.sync.accounts
      .flatMap((account) => account.calendars)
      .find((item) => item.id === name || item.name === name);
    if (!found) throw err("not_found", `mock: no synced calendar ${String(name)}`);
    return found;
  };
  switch (a.op) {
    case "server_removes": {
      const calendar = calendarNamed(a.calendar);
      lost.set(calendar, [...(lost.get(calendar) ?? []), ...calendar.remote.splice(0, Number(a.count))]);
      return null;
    }
    case "server_puts_back": {
      const calendar = calendarNamed(a.calendar);
      calendar.remote.push(...(lost.get(calendar) ?? []));
      lost.delete(calendar);
      return null;
    }
    case "server_adds": {
      const calendar = calendarNamed(a.calendar);
      for (let index = 0; index < Number(a.count); index++)
        calendar.remote.push(remote(`${String(a.title ?? "Event")} ${index + 1}`, 1 + (index % 20), [9, 10]));
      return null;
    }
    case "server_edits": {
      const link = M.sync.links.find((candidate) => candidate.event_id === a.event_id);
      const item = link && syncCalendar(link.calendar_id).remote.find((candidate) => candidate.uid === link.uid);
      if (!item) throw err("not_found", "mock: that event is not on the server");
      item.title = String(a.title);
      return null;
    }
    case "refuse_create": {
      const link = M.sync.links.find((candidate) => candidate.event_id === a.event_id);
      if (!link) throw err("not_found", "mock: that event is not in a synced calendar");
      link.pending = false;
      link.create_refused = true;
      syncChanged();
      return null;
    }
    case "unsendable": {
      // The service refuses the event's queued change for good, as a provider's `Unsendable` does.
      const link = M.sync.links.find((candidate) => candidate.event_id === a.event_id);
      if (!link) throw err("not_found", "mock: that event is not in a synced calendar");
      link.pending = true;
      link.unsendable = String(a.sentence);
      syncChanged();
      return null;
    }
    case "times_fixed": {
      const link = M.sync.links.find((candidate) => candidate.event_id === a.event_id);
      const item = link && syncCalendar(link.calendar_id).remote.find((candidate) => candidate.uid === link.uid);
      if (!link || !item) throw err("not_found", "mock: that event is not on the server");
      link.read_only = "series_times_fixed";
      item.read_only = "series_times_fixed";
      syncChanged();
      return null;
    }
    case "account":
      Object.assign(syncAccount(a.id ?? M.sync.accounts[0]?.id), a.set);
      syncChanged();
      return null;
    case "calendar":
      Object.assign(calendarNamed(a.calendar), a.set);
      syncChanged();
      return null;
    case "vault_copy":
      M.sync.vaultCopy = a.value !== false;
      syncChanged();
      return null;
    case "keychain_lost":
      // The vault on another Mac: no account's secret and no client's secret is there.
      for (const account of M.sync.accounts) account.secret = false;
      M.syncGoogleClientSecret = false;
      syncChanged();
      return null;
    case "hold_pass":
      M.syncHoldPass = a.value !== false;
      return null;
    case "finish_pass":
      for (const account of M.sync.accounts.filter((item) => !a.id || item.id === a.id)) finishPass(account);
      syncChanged();
      return null;
    case "hold_sign_in":
      M.syncHoldSignIn = a.value !== false;
      return null;
    case "admin_approval":
      M.syncAdminApproval = a.value !== false;
      return null;
    case "finish_sign_in":
      M.syncSignIn?.finish();
      return null;
    default:
      throw err("invalid", `mock: unknown calendar sync operation ${String(a.op)}`);
  }
}
