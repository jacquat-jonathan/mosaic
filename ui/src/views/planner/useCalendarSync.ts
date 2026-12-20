import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { calendarSync, onCalendarSyncChanged, type SyncEventView, type SyncOverview } from "../../ipc/calendarSync";
import { onPlannerReload } from "../../state/plannerChanges";
import { sentence, signInOf } from "../calendarAccounts/words";
import type { EventMark } from "./eventMarks";
import { t, tn } from "../../i18n";

/** A synced calendar the event editor can put an event into, or show as an event's calendar. */
export interface SyncedCalendarChoice {
  id: string;
  /** "Personal (iCloud)": the calendar's name and its account's. */
  label: string;
  /** Events can be added from Mosaic: it is being synced and neither side made it read-only. */
  writable: boolean;
}

export interface CalendarSyncState {
  calendars: SyncedCalendarChoice[];
  /** What sync knows of an event of this vault, by the event's id. */
  info(eventId: string | null | undefined): SyncEventView | null;
  /**
   * {@link CalendarSyncState.info}, asked of the host first when the events' sync state has not
   * been read yet (the view just opened, or the last read failed): before that, a read-only synced
   * event would look like one Mosaic may change. Rejects when it can't be read while the vault has a
   * calendar account: the event may be a read-only synced one, so it is not known to be
   * changeable. A vault with no account (or none known) is never held up by sync: `null`.
   */
  infoNow(eventId: string | null | undefined): Promise<SyncEventView | null>;
  /** What the grid marks on an event, by series id. */
  mark(seriesId: string): EventMark | null;
  /** What needs the person in Settings › Calendar accounts, one sentence each. */
  attention: string[];
  /** Reads the accounts and the events' sync state again. */
  reload(): void;
}

/** What the calendar view says above the grid, from the accounts as they are. */
export function syncAttention(overview: SyncOverview | null): string[] {
  if (!overview?.accounts.length) return [];
  if (overview.vault_copy) return [sentence(overview.vault_copy_message)];
  const out: string[] = [];
  for (const account of overview.accounts) {
    if (account.status === "needs_credentials")
      out.push(
        signInOf(overview.kinds, account) === "browser"
          ? t("“{name}” is not syncing: it needs you to sign in again.", { name: account.name })
          : t("“{name}” is not syncing: it needs your password.", { name: account.name }),
      );
    for (const calendar of account.calendars)
      if (calendar.needs_confirmation)
        out.push(
          tn(
            calendar.needs_confirmation.deletions,
            "Sync of “{name}” stopped before deleting {count} event. Nothing is deleted until you decide.",
            "Sync of “{name}” stopped before deleting {count} events. Nothing is deleted until you decide.",
            { name: calendar.name },
          ),
        );
  }
  if (overview.open_conflicts)
    out.push(
      tn(
        overview.open_conflicts,
        "Sync replaced {count} change you made in Mosaic. Your versions are kept for you to restore.",
        "Sync replaced {count} changes you made in Mosaic. Your versions are kept for you to restore.",
      ),
    );
  return out;
}

/** The synced calendars of `overview`, for the event editor's calendar picker. */
export function syncedCalendars(overview: SyncOverview | null): SyncedCalendarChoice[] {
  return (overview?.accounts ?? []).flatMap((account) =>
    account.calendars
      .filter((calendar) => calendar.enabled && !calendar.missing)
      .map((calendar) => ({
        id: calendar.id,
        label: `${calendar.name} (${account.name})`,
        writable: !calendar.server_read_only && !calendar.user_read_only && !overview?.vault_copy,
      })),
  );
}

/**
 * The calendar accounts as the calendar view needs them: which synced calendars there are and
 * what sync knows of each event. A vault with no account costs one small request and no more.
 */
export function useCalendarSync(root: string, current: () => boolean): CalendarSyncState {
  const [overview, setOverview] = useState<SyncOverview | null>(null),
    [infos, setInfos] = useState<Map<string, SyncEventView>>(() => new Map()),
    // The vault whose events' sync state `infos` holds, once it has been read.
    [readFor, setReadFor] = useState<string | null>(null);
  const version = useRef(0);
  // Whether this vault has a calendar account, as last read (`null`: not read yet). Kept when a
  // later read fails: an account doesn't go away because the planner was busy.
  const accounts = useRef<{ root: string; any: boolean } | null>(null);
  // Read when a request starts and when it answers: a caller's new function is no new request.
  const isCurrent = useRef(current);
  isCurrent.current = current;
  const reload = useCallback(() => {
    if (!root || !isCurrent.current()) return;
    const mine = ++version.current,
      valid = () => isCurrent.current() && mine === version.current;
    void (async () => {
      try {
        const next = await calendarSync.overview();
        if (!valid()) return;
        accounts.current = { root, any: next.accounts.length > 0 };
        setOverview(next);
        const list = next.accounts.length ? await calendarSync.eventInfos() : [];
        if (valid()) {
          setInfos(new Map(list.map((item) => [item.event_id, item])));
          setReadFor(root);
        }
      } catch {
        // The planner view says why the planner can't be read; sync adds nothing to that. What
        // syncs is not known now: `infoNow` asks again rather than take every event as free.
        if (valid()) {
          setOverview(null);
          setInfos(new Map());
          setReadFor(null);
        }
      }
    })();
  }, [root]);
  useEffect(() => {
    let stopped = false;
    const again = () => {
      if (!stopped) reload();
    };
    again();
    // A pass that ends, an account that changes, and an edit that now waits to be sent.
    const listening = onCalendarSyncChanged(again),
      planner = onPlannerReload(root, again);
    return () => {
      stopped = true;
      version.current++;
      planner.stop();
      void listening.then((stop) => stop());
    };
  }, [root, reload]);
  const calendars = useMemo(() => syncedCalendars(overview), [overview]),
    attention = useMemo(() => syncAttention(overview), [overview]),
    info = useCallback(
      (eventId: string | null | undefined) => (eventId ? (infos.get(eventId) ?? null) : null),
      [infos],
    ),
    mark = useCallback(
      (seriesId: string): EventMark | null => {
        const known = infos.get(seriesId);
        if (!known?.unsendable && !known?.read_only) return null;
        return {
          unsent: known.unsendable,
          fixed: known.read_only ? (known.times_only ? "series" : "all") : null,
        };
      },
      [infos],
    ),
    read = readFor === root,
    // Whether the vault has an account: as last read, or asked now. When neither tells (no read
    // has worked this session and this one fails too), the answer is not made up: the error goes
    // to the caller, which refuses the change rather than take the event as one that doesn't sync.
    hasAccount = useCallback(async () => {
      const known = accounts.current;
      if (known?.root === root) return known.any;
      const any = (await calendarSync.overview()).accounts.length > 0;
      accounts.current = { root, any };
      return any;
    }, [root]),
    infoNow = useCallback(
      async (eventId: string | null | undefined) => {
        if (read || !eventId) return info(eventId);
        try {
          return (await calendarSync.eventInfos()).find((item) => item.event_id === eventId) ?? null;
        } catch (error) {
          // Not read is not known, but only an account's calendar can make an event read-only:
          // a vault known to have no account keeps its events changeable.
          if (await hasAccount().catch(() => true)) throw error;
          return null;
        }
      },
      [read, info, hasAccount],
    );
  return useMemo(
    () => ({ calendars, info, infoNow, mark, attention, reload }),
    [calendars, info, infoNow, mark, attention, reload],
  );
}
