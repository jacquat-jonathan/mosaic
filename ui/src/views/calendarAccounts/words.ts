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
import { activeLanguage, msg, t, tc, tn } from "../../i18n";
import { date as formatDate, dateTime } from "../../i18n/format";

/** How an account signs in, from its kind in the host's list: in the browser or with a password.
 *  A kind the list doesn't name (an overview read before the kinds were) is read as this version
 *  always has: Google and Outlook in the browser, anything else with a password. */
export function signInOf(kinds: readonly SyncAccountKind[], account: Pick<SyncAccountView, "kind">): SyncSignIn {
  return (
    kinds.find((kind) => kind.id === account.kind)?.sign_in ??
    (account.kind === "google" || account.kind === "microsoft" ? "browser" : "password")
  );
}

/** Why an Outlook calendar is switched on read-only in Mosaic (the first-run gate), shown with it. */
export const OUTLOOK_READ_ONLY = msg(
  "Outlook calendars start read-only in Mosaic. Mosaic's Outlook support has not yet been checked against a real Microsoft account. Leave this on until the checks in Connect a calendar › Outlook › Before Mosaic changes an Outlook calendar have passed.",
);

/** How many changes made in Mosaic an account's service can't take, as a sentence; "" for none. */
export function unsendableCount(account: SyncAccountView, kindName: string): string {
  if (!account.unsendable) return "";
  return tn(
    account.unsendable,
    "1 change {kind} can't take was not sent. Open the event to see why; changing it tries again.",
    "{count} changes {kind} can't take were not sent. Open the event to see why; changing it tries again.",
    { kind: kindName },
  );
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
  return Number.isNaN(date.getTime()) ? value : dateTime(date, { dateStyle: "medium", timeStyle: "short" });
}

/** When an event is, from the planner's start value (a day for all-day events). */
export function eventTime(value: string | null): string {
  if (!value) return "";
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return formatDate(new Date(`${value}T12:00:00`), { dateStyle: "medium" });
  return when(value);
}

export type Tone = "neutral" | "warning" | "error";

/**
 * When a failed account is tried again, and whether asking now helps: the button skips the wait
 * Mosaic set itself, and never one the server asked for. After the server said it is busy without
 * saying how long, the button asks no sooner than a minute after that (`person_retry_at`).
 */
function retry(account: SyncAccountView, which: "sync" | "try"): string {
  if (!account.retry_at) return "";
  // The button's own label, as the account card shows it.
  const button = which === "sync" ? t("Sync now") : t("Try now");
  const time = when(account.retry_at);
  if (account.retry_asked_by_server)
    return t("The server asked Mosaic to wait: it tries again at {time}, and {button} does not try sooner.", {
      time,
      button,
    });
  if (account.person_retry_at && account.person_retry_at < account.retry_at)
    return t(
      "Mosaic tries again by itself at {time}; {button} tries from {from}, a minute after the server said it was busy.",
      { time, button, from: when(account.person_retry_at) },
    );
  if (account.person_retry_at)
    return t("Mosaic tries again by itself at {time}, and {button} does not try sooner.", { time, button });
  return t("Mosaic tries again by itself at {time}; {button} tries at once.", { time, button });
}

/**
 * The core's own sentence and the one shown for its kind. English shows the core's sentence (or the
 * kind's when the core has none). Another language shows the kind's sentence, and the core's as
 * `core`, a line in English under it: the core's words are shared with the CLI and agents.
 */
function byKind(core: string, kind: string): { detail: string; core?: string } {
  if (activeLanguage() === "en") return { detail: core || kind };
  return core ? { detail: kind, core } : { detail: kind };
}

/**
 * An account's state in a few words, the sentence that goes with it, and how loud to say it. In a
 * language other than English, `core` is the core's sentence, shown in English under `detail`.
 */
export function accountStatus(
  account: SyncAccountView,
  signIn: SyncSignIn,
): { label: string; detail: string; tone: Tone; core?: string } {
  if (account.running) return { label: t("Syncing…"), detail: "", tone: "neutral" };
  const detail = sentence(account.status_detail ?? "");
  switch (account.status) {
    case "disabled":
      return {
        label: tc("calendar account status", "Paused"),
        detail: t("Nothing is synced until you resume it."),
        tone: "neutral",
      };
    case "needs_credentials":
      return {
        label: signIn === "browser" ? t("Needs you to sign in again") : t("Needs your password"),
        ...byKind(detail, t("The calendar server refused the sign-in. Nothing is sent until you reconnect.")),
        tone: "warning",
      };
    case "needs_setup": {
      const again = retry(account, "try") || t("Mosaic tries again by itself.");
      const { detail: lead, core } = detail
        ? byKind(detail, t("Something outside Mosaic has to be set up before this account can sync."))
        : { detail: "", core: undefined };
      return {
        label: t("Waiting for setup"),
        detail: `${lead} ${again}`.trim(),
        tone: "warning",
        ...(core ? { core } : {}),
      };
    }
    default:
      if (account.last_error) {
        const error = sentence(account.last_error);
        return {
          label: t("Last sync failed"),
          ...(activeLanguage() === "en"
            ? { detail: `${error} ${retry(account, "sync")}`.trim() }
            : { detail: retry(account, "sync"), core: error }),
          tone: "error",
        };
      }
      // The account works, but one of its calendars is stopped until the person decides: the
      // badge must not say "Up to date" above that calendar's question.
      if (account.calendars.some((calendar) => calendar.enabled && !calendar.missing && needsThePerson(calendar)))
        return {
          label: t("Waiting for you"),
          detail: account.last_sync_at ? t("Last synced {time}.", { time: when(account.last_sync_at) }) : "",
          tone: "warning",
        };
      return account.last_sync_at
        ? {
            label: t("Up to date"),
            detail: t("Last synced {time}.", { time: when(account.last_sync_at) }),
            tone: "neutral",
          }
        : { label: t("Not synced yet"), detail: t("Switch on a calendar to sync it."), tone: "neutral" };
  }
}

const needsThePerson = (calendar: SyncCalendarView) => !!calendar.needs_confirmation || calendar.cannot_read_changes;

const events = (count: number) => tn(count, "{count} event", "{count} events");

/** A calendar's state in a sentence. */
export function calendarStatus(calendar: SyncCalendarView): string {
  if (calendar.missing) return t("The account no longer has this calendar. Its events stay in Mosaic.");
  if (!calendar.enabled) return t("Not synced.");
  if (calendar.needs_confirmation) return t("Waiting for you: deletions are held back.");
  if (calendar.cannot_read_changes) return t("The server won't say what changed in this calendar.");
  if (calendar.last_error)
    return activeLanguage() === "en"
      ? t("Last sync failed: {error}", { error: sentence(calendar.last_error) })
      : t("The last sync failed.");
  if (!calendar.last_sync_at) return t("Waiting for its first sync.");
  return t("{events} · synced {time}.", { events: events(calendar.events), time: when(calendar.last_sync_at) });
}

/**
 * The core's sentence that goes with `calendarStatus`, shown in English under it in a language
 * other than English (English puts it in the status itself); "" when there is none.
 */
export function calendarStatusCore(calendar: SyncCalendarView): string {
  const shown = calendar.enabled && !calendar.missing && !calendar.needs_confirmation && !calendar.cannot_read_changes;
  return shown && calendar.last_error && activeLanguage() !== "en" ? sentence(calendar.last_error) : "";
}

/** What a pass held back, for the confirmation: how many, from which calendar, in which direction. */
export function guardSentence(trip: SyncGuardTrip, calendar: string): string {
  const values = { deletions: trip.deletions, events: events(trip.total), calendar };
  return trip.direction === "pull"
    ? t(
        "The calendar account no longer has {deletions} of the {events} in “{calendar}”. Syncing would move them to Mosaic's Trash.",
        values,
      )
    : t(
        "{deletions} of the {events} in “{calendar}” are in Mosaic's Trash. Syncing would delete them from the calendar account.",
        values,
      );
}

export const guardAction = (trip: SyncGuardTrip) =>
  trip.direction === "pull"
    ? t("Move {events} to Trash", { events: events(trip.deletions) })
    : t("Delete {events} from the account", { events: events(trip.deletions) });

/** Why sync replaced the version of an event that Mosaic had. */
export function conflictReason(conflict: SyncConflictView): string {
  switch (conflict.kind) {
    case "both_changed":
      return t("It was changed in Mosaic and in the calendar account. The account's version is shown.");
    case "local_deleted_remote_changed":
      return t("It was in Mosaic's Trash and was changed in the calendar account, so it came back.");
    case "read_only_local_change":
      return t("It can't be changed from Mosaic, so the change made here was undone.");
    default:
      return t("The calendar server stored something other than what Mosaic sent.");
  }
}

/** How many events a first pass of a calendar would add. */
export const additions = (count: number) =>
  count
    ? t("{events} would be added to Mosaic.", { events: events(count) })
    : t("Nothing would be added: Mosaic already has its events.");

/** Which accounts the registration signs in: Microsoft's three names, or one organisation's tenant. */
export type TenantChoice = "common" | "organizations" | "consumers" | "one";

/** The tenant a choice signs in to: the choice itself, or the tenant entered for one organisation. */
export function tenantOf(choice: TenantChoice, tenantId: string): string {
  return choice === "one" ? tenantId.trim() : choice;
}

/** The choice and tenant field for a tenant Settings already has. */
export function choiceOf(tenant: string | null): { choice: TenantChoice; tenantId: string } {
  if (tenant === "common" || tenant === "organizations" || tenant === "consumers")
    return { choice: tenant, tenantId: "" };
  return tenant ? { choice: "one", tenantId: tenant } : { choice: "common", tenantId: "" };
}
