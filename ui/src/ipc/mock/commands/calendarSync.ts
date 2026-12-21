// The mock's calendar account commands (two-way sync): what `src-tauri/src/calendar_sync.rs` does,
// with the mock's own calendar servers. A sign-in completes without a browser.

import type { CreatePlannerEvent, PlannerEvent } from "../../types";
import type { commands, SyncAccountView, SyncGoogleClient, SyncMicrosoftClient } from "../../bindings";
import { M } from "../state";
import { err, checkGeneration } from "../files";
import { eventFields, nextPlannerId, plannerChanged, plannerNow, plannerRecord } from "../planner";
import { mockUpdateEvent } from "./events";
import {
  ACCESS_NOT_CONFIRMED,
  GUARD_CHANGED,
  MICROSOFT_REMOVED,
  SIGN_IN_WAITING,
  SYNC_KINDS,
  VAULT_COPY,
  accountView,
  calendarView,
  eventView,
  googleClientReady,
  microsoftClientReady,
  mockSyncConnect,
  mockSyncEditable,
  mockSyncEdited,
  mockSyncFree,
  mockSyncLink,
  mockSyncRequest,
  mockSyncPreview,
  mockSyncWritable,
  syncAccount,
  syncCalendar,
  syncChanged,
} from "../calendarSync";

const MISSING_CLIENT = "enter the OAuth client id and secret in Settings first";
/** The one password the mock's servers refuse. */
const WRONG_PASSWORD = "wrong";

const googleClient = (): SyncGoogleClient => ({ client_id: M.syncGoogleClient, ready: googleClientReady() });

/** The core's sentences for an app registration it can't use (`microsoft::CLIENT_*`, `TENANT_INVALID`). */
const MICROSOFT_CLIENT_MISSING = "enter the Application (client) ID of your app registration in Settings first";
const MICROSOFT_CLIENT_INVALID = "enter the Application (client) ID of your app registration in Microsoft Entra";
const MICROSOFT_TENANT_INVALID = "enter common, organizations, consumers, or your organisation's tenant ID or domain";
/** What Microsoft says when an administrator has to approve the app first (`AADSTS65001`). */
const MICROSOFT_ADMIN_APPROVAL =
  "Your organisation's administrator has to approve this app before you can sign in (AADSTS65001). Ask them to grant admin consent for your app registration.";
/** The address the mock's Microsoft names at sign-in. */
const MICROSOFT_USER = "ada@contoso.example";

const microsoftClient = (): SyncMicrosoftClient => ({
  client_id: M.syncMicrosoftClient?.client_id ?? null,
  tenant: M.syncMicrosoftClient?.tenant ?? null,
  ready: microsoftClientReady(),
});

/** `microsoft::guid`: eight, four, four, four and twelve hex digits, in lower case. */
const guid = (text: string) => {
  const value = text.trim().toLowerCase();
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value) ? value : null;
};

/** `microsoft::tenant`: one of the three Microsoft names, a GUID, or a domain. */
const tenantOf = (text: string) => {
  const value = text.trim().toLowerCase();
  const domain = value.includes(".") && value.split(".").every((label) => /^[a-z0-9-]+$/.test(label));
  return ["common", "organizations", "consumers"].includes(value) || guid(value) || domain ? value : null;
};

/** Waits for the "browser" when the test hook holds sign-ins; else the person agreed at once. */
function browser(): Promise<void> {
  if (M.syncSignIn) throw err("invalid", SIGN_IN_WAITING);
  if (!M.syncHoldSignIn) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const end = (settle: () => void) => () => {
      M.syncSignIn = null;
      settle();
      syncChanged();
    };
    M.syncSignIn = {
      finish: end(resolve),
      cancel: end(() => reject(err("invalid", "the sign-in was cancelled"))),
    };
    syncChanged();
  });
}

export const calendarSyncCommands = {
  calendarSyncOverview: async (generation) => {
    checkGeneration(generation);
    return {
      kinds: structuredClone(SYNC_KINDS),
      accounts: M.sync.accounts.map(accountView),
      vault_copy: M.sync.vaultCopy && M.sync.accounts.length > 0,
      vault_copy_message: VAULT_COPY,
      google_client: googleClient(),
      microsoft_client: microsoftClient(),
      open_conflicts: M.sync.conflicts.filter((conflict) => !conflict.resolved_at).length,
      signing_in: !!M.syncSignIn,
    };
  },
  calendarSyncConnectCaldav: async (name, server, username, password, _timezone, generation) => {
    checkGeneration(generation);
    if (!server.trim()) throw err("invalid", "enter the calendar server's address");
    if (!username.trim() || !password) throw err("invalid", "a calendar account needs a user name and a password");
    if (M.sync.vaultCopy) throw err("invalid", VAULT_COPY);
    if (password === WRONG_PASSWORD) throw err("invalid", "the calendar server refused the sign-in");
    const account = mockSyncConnect("caldav", name, username.trim());
    syncChanged();
    return accountView(account);
  },
  calendarSyncUpdatePassword: async (accountId, password, generation) => {
    checkGeneration(generation);
    const account = syncAccount(accountId);
    if (account.kind !== "caldav") throw err("invalid", "this account doesn't sign in with a password");
    if (!password) throw err("invalid", "enter the new password");
    mockSyncFree(account);
    if (password === WRONG_PASSWORD) throw err("invalid", "the calendar server refused the sign-in");
    Object.assign(account, {
      status: "active",
      status_detail: null,
      last_error: null,
      retry_at: null,
      retry_asked_by_server: false,
      person_retry_at: null,
      secret: true,
    });
    mockSyncRequest(account);
    syncChanged();
    return accountView(account);
  },
  calendarSyncSaveGoogleClient: async (file, clientId, clientSecret) => {
    let id: string | undefined;
    if (file?.trim()) {
      try {
        id = (JSON.parse(file) as { installed?: { client_id?: string } }).installed?.client_id?.trim();
      } catch {
        id = undefined;
      }
      if (!id) throw err("invalid", 'this is not the file of a "Desktop app" OAuth client');
    } else if (clientId?.trim() && clientSecret?.trim()) id = clientId.trim();
    else throw err("invalid", MISSING_CLIENT);
    // Only the id is kept, as in the app's settings; the secret is looked at and dropped.
    M.syncGoogleClient = id;
    M.syncGoogleClientSecret = true;
    syncChanged();
    return googleClient();
  },
  calendarSyncForgetGoogleClient: async () => {
    if (M.syncGoogleClient && M.sync.accounts.some((account) => account.kind === "google"))
      throw err(
        "invalid",
        "a Google account in this vault signs in with this OAuth client; remove that account first, or replace the client instead",
      );
    M.syncGoogleClient = null;
    M.syncGoogleClientSecret = false;
    syncChanged();
    return googleClient();
  },
  calendarSyncSignInGoogle: async (name, address, _timezone, generation) => {
    checkGeneration(generation);
    const user = address.trim();
    if (!user.includes("@") || /\s/.test(user)) throw err("invalid", "enter the account's Google address");
    if (M.sync.vaultCopy) throw err("invalid", VAULT_COPY);
    if (!googleClientReady()) throw err("invalid", MISSING_CLIENT);
    await browser();
    const account = mockSyncConnect("google", name, user);
    syncChanged();
    return accountView(account);
  },
  calendarSyncSaveMicrosoftClient: async (clientId, tenant) => {
    const id = guid(clientId);
    if (!id) throw err("invalid", clientId.trim() ? MICROSOFT_CLIENT_INVALID : MICROSOFT_CLIENT_MISSING);
    const kept = tenantOf(tenant);
    if (!kept) throw err("invalid", MICROSOFT_TENANT_INVALID);
    M.syncMicrosoftClient = { client_id: id, tenant: kept };
    syncChanged();
    return microsoftClient();
  },
  calendarSyncForgetMicrosoftClient: async () => {
    if (M.syncMicrosoftClient && M.sync.accounts.some((account) => account.kind === "microsoft"))
      throw err(
        "invalid",
        "an Outlook account in this vault signs in with this app registration; remove that account first, or replace the registration instead",
      );
    M.syncMicrosoftClient = null;
    syncChanged();
    return microsoftClient();
  },
  calendarSyncSignInMicrosoft: async (name, _timezone, generation) => {
    checkGeneration(generation);
    if (M.sync.vaultCopy) throw err("invalid", VAULT_COPY);
    if (!microsoftClientReady()) throw err("invalid", MICROSOFT_CLIENT_MISSING);
    await browser();
    if (M.syncAdminApproval) throw err("invalid", MICROSOFT_ADMIN_APPROVAL);
    const account = mockSyncConnect("microsoft", name.trim() || "Outlook", MICROSOFT_USER);
    syncChanged();
    return accountView(account);
  },
  calendarSyncCancelSignIn: async () => {
    M.syncSignIn?.cancel();
  },
  calendarSyncReauthorize: async (accountId, generation) => {
    checkGeneration(generation);
    const account = syncAccount(accountId);
    if (account.kind !== "google" && account.kind !== "microsoft")
      throw err("invalid", "this account doesn't sign in in the browser");
    if (M.sync.vaultCopy) throw err("invalid", VAULT_COPY);
    mockSyncFree(account);
    // A sign-in can't start without the client: the browser is not opened.
    if (account.kind === "google" && !googleClientReady()) throw err("invalid", MISSING_CLIENT);
    // An Outlook account signs in with the registration it was connected with if Settings has none.
    await browser();
    if (account.kind === "microsoft" && M.syncAdminApproval) throw err("invalid", MICROSOFT_ADMIN_APPROVAL);
    Object.assign(account, {
      status: "active",
      status_detail: null,
      last_error: null,
      retry_at: null,
      retry_asked_by_server: false,
      person_retry_at: null,
      secret: true,
    });
    mockSyncRequest(account);
    syncChanged();
    return accountView(account);
  },
  calendarSyncPreview: async (accountId, calendarIds, generation) => {
    checkGeneration(generation);
    return mockSyncPreview(syncAccount(accountId), calendarIds);
  },
  calendarSyncSetCalendar: async (calendarId, enabled, readOnly, generation) => {
    checkGeneration(generation);
    const calendar = syncCalendar(calendarId);
    if (enabled !== null) calendar.enabled = enabled;
    if (readOnly !== null) calendar.user_read_only = readOnly;
    if (calendar.enabled) mockSyncRequest(syncAccount(calendar.account_id));
    syncChanged();
    return calendarView(calendar);
  },
  calendarSyncNow: async (accountId, generation) => {
    checkGeneration(generation);
    if (M.sync.vaultCopy) throw err("invalid", VAULT_COPY);
    const accounts = accountId
      ? [syncAccount(accountId)]
      : M.sync.accounts.filter((account) => account.status !== "disabled");
    const asked = accounts.map((account) => [account.id, mockSyncRequest(account, "person")] as const);
    syncChanged();
    const ids = (answer: "started" | "queued") => asked.filter(([, was]) => was === answer).map(([id]) => id);
    return { started: ids("started"), queued: ids("queued") };
  },
  calendarSyncConfirmDeletions: async (calendarId, at, deletions, generation) => {
    checkGeneration(generation);
    const calendar = syncCalendar(calendarId);
    if (!calendar.needs_confirmation) throw err("invalid", "this calendar has no deletions waiting for confirmation");
    // An answer to the report that was shown, and to no later one.
    if (calendar.needs_confirmation.at !== at || calendar.needs_confirmation.deletions !== deletions) {
      syncChanged();
      throw err("conflict", GUARD_CHANGED);
    }
    // For the next pass only, and only for the events that were shown (so at most that many).
    calendar.approved = [...calendar.held];
    mockSyncRequest(syncAccount(calendar.account_id));
    syncChanged();
    return calendarView(calendar);
  },
  calendarSyncRelistCalendar: async (calendarId, generation) => {
    checkGeneration(generation);
    const calendar = syncCalendar(calendarId);
    calendar.cannot_read_changes = false;
    calendar.last_error = null;
    mockSyncRequest(syncAccount(calendar.account_id));
    syncChanged();
    return calendarView(calendar);
  },
  calendarSyncSetAccountEnabled: async (accountId, enabled, generation) => {
    checkGeneration(generation);
    const account = syncAccount(accountId);
    if (!enabled) account.status = "disabled";
    else if (account.status === "disabled") {
      account.status = "active";
      mockSyncRequest(account);
    }
    syncChanged();
    return accountView(account) satisfies SyncAccountView;
  },
  calendarSyncRemoveAccount: async (accountId, trashEvents, generation) => {
    checkGeneration(generation);
    const account = syncAccount(accountId),
      at = plannerNow();
    mockSyncFree(account);
    for (const link of M.sync.links.filter((candidate) => candidate.account_id === account.id)) {
      const event = M.plannerEvents.find((candidate) => candidate.id === link.event_id);
      if (trashEvents && event && !event.trashed_at)
        Object.assign(event, {
          archived_at: event.archived_at ?? at,
          trashed_at: at,
          revision: event.revision + 1,
          updated_at: at,
        });
    }
    M.sync.links = M.sync.links.filter((link) => link.account_id !== account.id);
    M.sync.conflicts = M.sync.conflicts.filter((conflict) => conflict.account_id !== account.id);
    M.sync.accounts.splice(M.sync.accounts.indexOf(account), 1);
    plannerChanged([]);
    syncChanged();
    // The mock's Google confirms the end of the sign-in unless the account says it doesn't.
    // Microsoft has no way for an app to end its own access: the notice says where to do it.
    if (account.kind === "microsoft") return { notice: MICROSOFT_REMOVED };
    return {
      notice: account.kind === "google" && account.status_detail === "revoke-fails" ? ACCESS_NOT_CONFIRMED : null,
    };
  },
  calendarSyncAdoptVault: async (generation) => {
    checkGeneration(generation);
    M.sync.vaultCopy = false;
    syncChanged();
    return null;
  },
  calendarSyncConflicts: async (includeResolved, generation) => {
    checkGeneration(generation);
    return structuredClone(M.sync.conflicts.filter((conflict) => includeResolved || !conflict.resolved_at)).reverse();
  },
  calendarSyncRestoreConflict: async (id, generation) => {
    checkGeneration(generation);
    const conflict = M.sync.conflicts.find((candidate) => candidate.id === id),
      event = conflict && M.plannerEvents.find((candidate) => candidate.id === conflict.event_id);
    if (!conflict || !event) throw err("not_found", `not found: sync conflict/${id}`);
    if (conflict.resolved_at) throw err("invalid", "this conflict was already restored or dismissed");
    mockSyncEditable(
      event.id,
      event.start_value !== conflict.local_start ||
        event.end_value !== conflict.local_end ||
        event.all_day !== conflict.local_all_day,
    );
    mockSyncEdited(event.id);
    Object.assign(event, {
      title: conflict.local_title,
      start_value: conflict.local_start,
      end_value: conflict.local_end,
      all_day: conflict.local_all_day,
      revision: event.revision + 1,
      updated_at: plannerNow(),
    });
    Object.assign(conflict, { resolved_at: plannerNow(), resolution: "restored" });
    plannerChanged([event.id]);
    syncChanged();
    return structuredClone(event);
  },
  calendarSyncDismissConflict: async (id, generation) => {
    checkGeneration(generation);
    const conflict = M.sync.conflicts.find((candidate) => candidate.id === id && !candidate.resolved_at);
    if (!conflict) throw err("not_found", `not found: open sync conflict/${id}`);
    Object.assign(conflict, { resolved_at: plannerNow(), resolution: "dismissed" });
    syncChanged();
    return null;
  },
  calendarSyncLog: async (beforeId, limit, generation) => {
    checkGeneration(generation);
    return structuredClone(
      M.sync.log
        .filter((entry) => beforeId === null || entry.id < beforeId)
        .reverse()
        .slice(0, Math.min(Math.max(limit, 1), 200)),
    );
  },
  calendarSyncEventInfos: async (generation) => {
    checkGeneration(generation);
    return M.sync.links.map(eventView);
  },
  calendarSyncCreateEvent: async (input, calendarId, generation) => {
    checkGeneration(generation);
    const calendar = syncCalendar(calendarId);
    mockSyncWritable(calendar);
    const title = input.title.trim();
    if (!title) throw err("invalid", "Event title cannot be empty");
    const at = plannerNow(),
      event: PlannerEvent = {
        ...eventFields(structuredClone(input) as CreatePlannerEvent),
        id: nextPlannerId("event"),
        series_id: null,
        title,
        revision: 1,
        created_at: at,
        updated_at: at,
        archived_at: null,
        trashed_at: null,
      };
    M.plannerEvents.push(event);
    mockSyncLink(event, calendar);
    plannerRecord("event", event.id, "created", "Created event");
    plannerChanged([event.id]);
    return structuredClone(event);
  },
  calendarSyncMoveEvent: async (eventId, calendarId, input, generation) => {
    checkGeneration(generation);
    const event = M.plannerEvents.find((candidate) => candidate.id === eventId && !candidate.series_id);
    if (!event) throw err("not_found", `not found: planner event/${eventId}`);
    // The edit and the move are one change, as in the core's one transaction: when either is
    // refused, the event and its history are as they were.
    const before = structuredClone(event),
      recorded = M.plannerActivities.length;
    try {
      if (input) mockUpdateEvent(event, input);
      if (event.trashed_at) throw err("invalid", "restore the event from Trash before moving it to a calendar");
      if (M.sync.links.some((link) => link.event_id === event.id))
        throw err("invalid", "this event already belongs to a synced calendar");
      const calendar = syncCalendar(calendarId);
      mockSyncWritable(calendar);
      const link = mockSyncLink(event, calendar);
      plannerRecord("event", event.id, "moved", "Moved event to a synced calendar");
      plannerChanged([event.id]);
      return eventView(link);
    } catch (refused) {
      for (const key of Object.keys(event)) if (!(key in before)) delete (event as Record<string, unknown>)[key];
      Object.assign(event, before);
      M.plannerActivities.length = recorded;
      throw refused;
    }
  },
} satisfies Partial<typeof commands>;
