// Calendar accounts (two-way sync): the commands of src-tauri/src/calendar_sync.rs. Kept out of
// ./api.ts so that only the views that use them load them. A password or an OAuth client file
// goes through here once, as an argument; no answer and no event carries one.

import { cmd, listenTo } from "./api";
import type { CreateEvent, UpdateEvent } from "./bindings";
import { isCurrentSession, sessionGeneration, type VaultSession } from "../state/vaultSession";

export type {
  CalendarSyncReport,
  ReadOnlyReason,
  SyncAccountKind,
  SyncAccountView,
  SyncCalendarView,
  SyncConflictView,
  SyncEventView,
  SyncGoogleClient,
  SyncGuardTrip,
  SyncMicrosoftClient,
  SyncOverview,
  SyncReport,
  SyncServerPreset,
  SyncSignIn,
} from "./bindings";

export const calendarSync = {
  overview: (generation = sessionGeneration()) => cmd.calendarSyncOverview(generation),
  connectCaldav: (
    account: { name: string; server: string; username: string; password: string; timezone: string },
    generation = sessionGeneration(),
  ) =>
    cmd.calendarSyncConnectCaldav(
      account.name,
      account.server,
      account.username,
      account.password,
      account.timezone,
      generation,
    ),
  updatePassword: (accountId: string, password: string, generation = sessionGeneration()) =>
    cmd.calendarSyncUpdatePassword(accountId, password, generation),
  /** The downloaded client file as text, or the id and the secret typed in. */
  saveGoogleClient: (client: { file: string } | { clientId: string; clientSecret: string }) =>
    "file" in client
      ? cmd.calendarSyncSaveGoogleClient(client.file, null, null)
      : cmd.calendarSyncSaveGoogleClient(null, client.clientId, client.clientSecret),
  forgetGoogleClient: () => cmd.calendarSyncForgetGoogleClient(),
  /** Opens the browser and waits for the person there: up to five minutes, or until `cancelSignIn`. */
  signInGoogle: (account: { name: string; address: string; timezone: string }, generation = sessionGeneration()) =>
    cmd.calendarSyncSignInGoogle(account.name, account.address, account.timezone, generation),
  /** The Application (client) ID of the owner's Entra app registration and the tenant to sign in to. */
  saveMicrosoftClient: (client: { clientId: string; tenant: string }) =>
    cmd.calendarSyncSaveMicrosoftClient(client.clientId, client.tenant),
  forgetMicrosoftClient: () => cmd.calendarSyncForgetMicrosoftClient(),
  /** Opens the browser and waits for the person there, as `signInGoogle`; Microsoft names the address. */
  signInMicrosoft: (account: { name: string; timezone: string }, generation = sessionGeneration()) =>
    cmd.calendarSyncSignInMicrosoft(account.name, account.timezone, generation),
  cancelSignIn: () => cmd.calendarSyncCancelSignIn(),
  reauthorize: (accountId: string, generation = sessionGeneration()) =>
    cmd.calendarSyncReauthorize(accountId, generation),
  preview: (accountId: string, calendarIds: string[], generation = sessionGeneration()) =>
    cmd.calendarSyncPreview(accountId, calendarIds, generation),
  setCalendar: (
    calendarId: string,
    change: { enabled?: boolean; readOnly?: boolean },
    generation = sessionGeneration(),
  ) => cmd.calendarSyncSetCalendar(calendarId, change.enabled ?? null, change.readOnly ?? null, generation),
  now: (accountId: string | null = null, generation = sessionGeneration()) =>
    cmd.calendarSyncNow(accountId, generation),
  /**
   * Allows the deletions a pass held back. `at` and `deletions` are those of the report the
   * person was shown (`needs_confirmation`): any other report is refused with `conflict`.
   */
  confirmDeletions: (calendarId: string, at: string, deletions: number, generation = sessionGeneration()) =>
    cmd.calendarSyncConfirmDeletions(calendarId, at, deletions, generation),
  relistCalendar: (calendarId: string, generation = sessionGeneration()) =>
    cmd.calendarSyncRelistCalendar(calendarId, generation),
  setAccountEnabled: (accountId: string, enabled: boolean, generation = sessionGeneration()) =>
    cmd.calendarSyncSetAccountEnabled(accountId, enabled, generation),
  removeAccount: (accountId: string, trashEvents: boolean, generation = sessionGeneration()) =>
    cmd.calendarSyncRemoveAccount(accountId, trashEvents, generation),
  adoptVault: (generation = sessionGeneration()) => cmd.calendarSyncAdoptVault(generation),
  conflicts: (includeResolved = false, generation = sessionGeneration()) =>
    cmd.calendarSyncConflicts(includeResolved, generation),
  restoreConflict: (id: number, generation = sessionGeneration()) => cmd.calendarSyncRestoreConflict(id, generation),
  dismissConflict: (id: number, generation = sessionGeneration()) => cmd.calendarSyncDismissConflict(id, generation),
  log: (beforeId: number | null = null, limit = 50, generation = sessionGeneration()) =>
    cmd.calendarSyncLog(beforeId, limit, generation),
  eventInfos: (generation = sessionGeneration()) => cmd.calendarSyncEventInfos(generation),
  createEvent: (input: CreateEvent, calendarId: string, generation = sessionGeneration()) =>
    cmd.calendarSyncCreateEvent(input, calendarId, generation),
  /**
   * Puts a local event into a synced calendar. With `edit`, the event is rewritten in the same
   * step: both happen or neither, so a refused move saves nothing of the edit.
   */
  moveEvent: (eventId: string, calendarId: string, edit: UpdateEvent | null = null, generation = sessionGeneration()) =>
    cmd.calendarSyncMoveEvent(eventId, calendarId, edit, generation),
};

/** A pass started or ended, or an account or calendar changed: ask for the overview again. */
export const onCalendarSyncChanged = (cb: () => void) =>
  listenTo<{ session?: VaultSession }>("calendar-sync-changed", (event) => {
    if (isCurrentSession(event.session)) cb();
  });
