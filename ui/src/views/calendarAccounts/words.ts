// Plain words for what calendar sync reports. Sentences the core provides are shown as they are
// (see docs/CALENDAR_SYNC.md); these only say which state an account or a calendar is in.

import type {
  SyncAccountKind,
  SyncAccountView,
  SyncCalendarView,
  SyncConflictView,
  SyncGuardTrip,
  SyncSignIn,
} from "../../ipc/calendarSync";

/** How an account signs in, from its kind in the host's list: in the browser or with a password.
 *  A kind the list doesn't name (an overview read before the kinds were) is read as this version
 *  always has: Google in the browser, anything else with a password. */
export function signInOf(kinds: readonly SyncAccountKind[], account: Pick<SyncAccountView, "kind">): SyncSignIn {
  return (
    kinds.find((kind) => kind.id === account.kind)?.sign_in ?? (account.kind === "google" ? "browser" : "password")
  );
}

/** How many changes made in Mosaic an account's service can't take, as a sentence; "" for none. */
export function unsendableCount(account: SyncAccountView, kindName: string): string {
  if (!account.unsendable) return "";
  const one = account.unsendable === 1;
  return `${one ? "1 change" : `${account.unsendable} changes`} ${kindName} can't take ${one ? "was" : "were"} not sent. Open the event to see why; changing it tries again.`;
}

/** A sentence from the core, as a sentence: capital first letter, full stop. */
export function sentence(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return "";
  const capital = trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
  return /[.!?…]$/.test(capital) ? capital : `${capital}.`;
}

/** A date and time for the person, in their own time zone. */
export function when(value: string | null): string {
  if (!value) return "";
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? value
    : date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

/** When an event is, from the planner's start value (a day for all-day events). */
export function eventTime(value: string | null): string {
  if (!value) return "";
  if (/^\d{4}-\d{2}-\d{2}$/.test(value))
    return new Date(`${value}T12:00:00`).toLocaleDateString(undefined, { dateStyle: "medium" });
  return when(value);
}

export type Tone = "neutral" | "warning" | "error";

/**
 * When a failed account is tried again, and whether asking now helps: the button skips the wait
 * Mosaic set itself, and never one the server asked for. After the server said it is busy without
 * saying how long, the button asks no sooner than a minute after that (`person_retry_at`).
 */
function retry(account: SyncAccountView, button: "Sync now" | "Try now"): string {
  if (!account.retry_at) return "";
  if (account.retry_asked_by_server)
    return `The server asked Mosaic to wait: it tries again at ${when(account.retry_at)}, and ${button} does not try sooner.`;
  if (account.person_retry_at && account.person_retry_at < account.retry_at)
    return `Mosaic tries again by itself at ${when(account.retry_at)}; ${button} tries from ${when(account.person_retry_at)}, a minute after the server said it was busy.`;
  if (account.person_retry_at)
    return `Mosaic tries again by itself at ${when(account.retry_at)}, and ${button} does not try sooner.`;
  return `Mosaic tries again by itself at ${when(account.retry_at)}; ${button} tries at once.`;
}

/** An account's state in a few words, the sentence that goes with it, and how loud to say it. */
export function accountStatus(
  account: SyncAccountView,
  signIn: SyncSignIn,
): { label: string; detail: string; tone: Tone } {
  if (account.running) return { label: "Syncing…", detail: "", tone: "neutral" };
  const detail = sentence(account.status_detail ?? "");
  switch (account.status) {
    case "disabled":
      return { label: "Paused", detail: "Nothing is synced until you resume it.", tone: "neutral" };
    case "needs_credentials":
      return {
        label: signIn === "browser" ? "Needs you to sign in again" : "Needs your password",
        detail: detail || "The calendar server refused the sign-in. Nothing is sent until you reconnect.",
        tone: "warning",
      };
    case "needs_setup":
      return {
        label: "Waiting for setup",
        detail: `${detail} ${retry(account, "Try now") || "Mosaic tries again by itself."}`.trim(),
        tone: "warning",
      };
    default:
      if (account.last_error)
        return {
          label: "Last sync failed",
          detail: `${sentence(account.last_error)} ${retry(account, "Sync now")}`.trim(),
          tone: "error",
        };
      // The account works, but one of its calendars is stopped until the person decides: the
      // badge must not say "Up to date" above that calendar's question.
      if (account.calendars.some((calendar) => calendar.enabled && !calendar.missing && needsThePerson(calendar)))
        return {
          label: "Waiting for you",
          detail: account.last_sync_at ? `Last synced ${when(account.last_sync_at)}.` : "",
          tone: "warning",
        };
      return account.last_sync_at
        ? { label: "Up to date", detail: `Last synced ${when(account.last_sync_at)}.`, tone: "neutral" }
        : { label: "Not synced yet", detail: "Switch on a calendar to sync it.", tone: "neutral" };
  }
}

const needsThePerson = (calendar: SyncCalendarView) => !!calendar.needs_confirmation || calendar.cannot_read_changes;

const events = (count: number) => `${count} ${count === 1 ? "event" : "events"}`;

/** A calendar's state in a sentence. */
export function calendarStatus(calendar: SyncCalendarView): string {
  if (calendar.missing) return "The account no longer has this calendar. Its events stay in Mosaic.";
  if (!calendar.enabled) return "Not synced.";
  if (calendar.needs_confirmation) return "Waiting for you: deletions are held back.";
  if (calendar.cannot_read_changes) return "The server won't say what changed in this calendar.";
  if (calendar.last_error) return `Last sync failed: ${sentence(calendar.last_error)}`;
  if (!calendar.last_sync_at) return "Waiting for its first sync.";
  return `${events(calendar.events)} · synced ${when(calendar.last_sync_at)}.`;
}

/** What a pass held back, for the confirmation: how many, from which calendar, in which direction. */
export function guardSentence(trip: SyncGuardTrip, calendar: string): string {
  const share = `${trip.deletions} of the ${events(trip.total)}`;
  return trip.direction === "pull"
    ? `The calendar account no longer has ${share} in “${calendar}”. Syncing would move them to Mosaic's Trash.`
    : `${share} in “${calendar}” are in Mosaic's Trash. Syncing would delete them from the calendar account.`;
}

export const guardAction = (trip: SyncGuardTrip) =>
  trip.direction === "pull"
    ? `Move ${events(trip.deletions)} to Trash`
    : `Delete ${events(trip.deletions)} from the account`;

/** Why sync replaced the version of an event that Mosaic had. */
export function conflictReason(conflict: SyncConflictView): string {
  switch (conflict.kind) {
    case "both_changed":
      return "It was changed in Mosaic and in the calendar account. The account's version is shown.";
    case "local_deleted_remote_changed":
      return "It was in Mosaic's Trash and was changed in the calendar account, so it came back.";
    case "read_only_local_change":
      return "It can't be changed from Mosaic, so the change made here was undone.";
    default:
      return "The calendar server stored something other than what Mosaic sent.";
  }
}

/** How many events a first pass of a calendar would add. */
export const additions = (count: number) =>
  count ? `${events(count)} would be added to Mosaic.` : "Nothing would be added: Mosaic already has its events.";
