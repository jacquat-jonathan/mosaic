import { useCallback, useEffect, useId, useRef, useState, type FormEvent } from "react";
import {
  Badge,
  Button,
  Dialog,
  MenuButton,
  Notice,
  SettingsGroup,
  Switch,
  TextField,
} from "../../design-system/components";
import {
  calendarSync,
  onCalendarSyncChanged,
  type SyncAccountView,
  type SyncCalendarView,
  type SyncConflictView,
  type SyncOverview,
  type SyncReport,
} from "../../ipc/calendarSync";
import type { SyncLogEntry } from "../../ipc/bindings";
import { errorMessage } from "../../ipc/types";
import { useVault } from "../../state/vault";
import { DesignSystemScope } from "../DesignSystemScope";
import { AddAccountDialog } from "./AddAccountDialog";
import {
  OUTLOOK_READ_ONLY,
  accountStatus,
  signInOf,
  unsendableCount,
  additions,
  calendarStatus,
  calendarStatusCore,
  conflictReason,
  eventTime,
  guardAction,
  guardSentence,
  sentence,
  when,
} from "./words";
import "./calendarAccounts.css";
import { activeLanguage, type MessageKey, msg, t, tc, tn, tx } from "../../i18n";

/** How long after the numbers in the deletion dialog changed a click on its Delete button is ignored. */
const GUARD_SETTLE_MS = 1000;

type Asking =
  | { kind: "add" }
  | { kind: "remove"; account: SyncAccountView }
  | { kind: "password"; account: SyncAccountView }
  | { kind: "reauthorize"; account: SyncAccountView }
  // The Google sign-in client is entered again: for an account that waits for it, or on its own.
  | { kind: "client"; account: SyncAccountView | null }
  // The report the person is looking at: its calendar, and the time and count that name it.
  // `changed`: when a newer report took the place of the one first shown (`Date.now()`);
  // `gone`: no deletions wait any more.
  | { kind: "guard"; calendar: string; at: string; deletions: number; changed?: number; gone?: boolean }
  | { kind: "enable"; calendar: SyncCalendarView; report: SyncReport | null };

/**
 * Settings › Calendar accounts: the accounts of the open vault with their calendars, what each is
 * doing in plain words, and everything a person decides about them. Loaded on demand.
 */
export default function CalendarAccounts() {
  const root = useVault((state) => state.vault?.root ?? null);
  const live = useRef(true),
    asked = useRef(0),
    lock = useRef(false),
    signingIn = useRef(false),
    opener = useRef<HTMLElement | null>(null),
    keep = useRef<HTMLButtonElement>(null),
    // Each account card's heading, by account id: where focus goes when the button that opened a
    // dialog is gone once it closes.
    headings = useRef(new Map<string, HTMLHeadingElement>()),
    focusAfter = useRef<HTMLElement | null>(null);
  const passwordForm = useId();
  const [overview, setOverview] = useState<SyncOverview | null>(null),
    [conflicts, setConflicts] = useState<SyncConflictView[]>([]),
    [log, setLog] = useState<SyncLogEntry[] | null>(null),
    [asking, setAsking] = useState<Asking | null>(null),
    [busy, setBusy] = useState(false),
    [error, setError] = useState<string | null>(null),
    [notice, setNotice] = useState<string | null>(null),
    [password, setPassword] = useState(""),
    [trash, setTrash] = useState(false);
  const current = useCallback(() => live.current && root === (useVault.getState().vault?.root ?? null), [root]);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
      // Leaving Settings while the browser is open ends the wait: nothing stays listening, and
      // the account is free for its next pass.
      if (signingIn.current) void calendarSync.cancelSignIn();
    };
  }, []);

  const load = useCallback(async () => {
    if (!root) return;
    // Every change is announced and each asks again: only the newest question's answer is
    // shown, so an answer that was overtaken (taken while a pass ran, say) can't come last.
    const mine = ++asked.current,
      valid = () => current() && mine === asked.current;
    try {
      const next = await calendarSync.overview();
      const open = next.open_conflicts ? await calendarSync.conflicts(false) : [];
      if (!valid()) return;
      setOverview(next);
      setConflicts(open);
    } catch (reason) {
      if (valid()) setError(sentence(errorMessage(reason)));
    }
  }, [root, current]);
  useEffect(() => {
    void load();
    // A pass that starts or ends, here or on the timer, is announced: the list follows.
    const listening = onCalendarSyncChanged(() => void load());
    return () => void listening.then((stop) => stop());
  }, [load]);

  /** One change at a time; its failure is shown as a sentence and the list is read again. */
  const run = async (action: () => Promise<unknown>) => {
    if (lock.current || !current()) return false;
    lock.current = true;
    setBusy(true);
    setError(null);
    let done = false;
    try {
      await action();
      done = true;
    } catch (reason) {
      if (current()) setError(sentence(errorMessage(reason)));
    } finally {
      lock.current = false;
      if (current()) {
        setBusy(false);
        await load();
      }
    }
    return done;
  };
  // A dialog gives focus back to the button that opened it. That button is always passed in:
  // WebKit on macOS (the app's WKWebView) doesn't focus a button that is clicked, so the focused
  // element is not it.
  const ask = (next: Asking, from: HTMLElement | null) => {
    opener.current = from;
    setError(null);
    setAsking(next);
  };
  const close = () => {
    setAsking(null);
    setPassword("");
    setTrash(false);
  };

  /** Whether the calendar belongs to an Outlook account: those are switched on read-only in Mosaic. */
  const outlook = (calendar: SyncCalendarView) =>
    overview?.accounts.find((account) => account.id === calendar.account_id)?.kind === "microsoft";
  /** Switches a calendar on: an Outlook calendar read-only in Mosaic, until the owner's first run has passed. */
  const switchOn = (calendar: SyncCalendarView) =>
    run(() => calendarSync.setCalendar(calendar.id, { enabled: true, readOnly: outlook(calendar) ? true : undefined }));
  /** A calendar that has never synced is looked into first; the person then switches it on. */
  const toggle = (calendar: SyncCalendarView, enabled: boolean, from: HTMLElement) => {
    if (!enabled) return void run(() => calendarSync.setCalendar(calendar.id, { enabled }));
    if (calendar.last_sync_at) return void switchOn(calendar);
    void run(async () => {
      let report: SyncReport | null = null;
      try {
        report = await calendarSync.preview(calendar.account_id, [calendar.id]);
      } finally {
        if (current()) ask({ kind: "enable", calendar, report }, from);
      }
    });
  };
  const reconnect = (account: SyncAccountView, from: HTMLElement | null) => {
    if (signInOf(overview?.kinds ?? [], account) !== "browser") return ask({ kind: "password", account }, from);
    // Signing in again needs the client: when this Mac's Keychain doesn't have it, it comes first.
    if (account.needs_client) return ask({ kind: "client", account }, from);
    ask({ kind: "reauthorize", account }, from);
    void run(async () => {
      signingIn.current = true;
      try {
        await calendarSync.reauthorize(account.id);
      } finally {
        signingIn.current = false;
      }
    }).then(() => {
      if (current()) setAsking((open) => (open?.kind === "reauthorize" ? null : open));
    });
  };
  const savePassword = (event: FormEvent, account: SyncAccountView) => {
    event.preventDefault();
    const secret = password;
    // The field is emptied whether the server takes the password or not.
    setPassword("");
    void run(() => calendarSync.updatePassword(account.id, secret)).then((done) => {
      if (done && current()) close();
    });
  };
  const remove = (account: SyncAccountView) =>
    void run(async () => {
      const removed = await calendarSync.removeAccount(account.id, trash);
      if (!current()) return;
      setNotice(removed.notice);
      close();
    });

  // The deletion dialog shows what waits now, not what waited when it was opened. When a pass
  // puts another report in its place (or none), the dialog stays where it is and shows the new
  // numbers (or that nothing waits), with focus on "Keep the events": a confirmation is an
  // answer to the numbers the person read, never to newer ones, and nothing moves under a click
  // that was already on its way.
  const guarded =
    asking?.kind === "guard"
      ? (overview?.accounts.flatMap((account) => account.calendars).find((item) => item.id === asking.calendar) ?? null)
      : null;
  const trip = guarded?.needs_confirmation ?? null;
  const shown = asking?.kind === "guard" ? asking : null;
  // Also after "no longer waiting": a pass that holds deletions again brings them into the
  // dialog, under the same rules.
  const replaced =
    !!shown && !!overview && (shown.gone ? !!trip : trip?.at !== shown.at || trip?.deletions !== shown.deletions);
  useEffect(() => {
    if (!replaced || !shown) return;
    setAsking(
      trip
        ? { ...shown, at: trip.at, deletions: trip.deletions, gone: false, changed: Date.now() }
        : { ...shown, gone: true, changed: Date.now() },
    );
    keep.current?.focus();
  }, [replaced, shown, trip]);
  // Runs after the closed dialog has given focus back (a child's cleanup comes first), so this
  // wins over a button that is about to go.
  useEffect(() => {
    const target = focusAfter.current;
    if (asking || !target) return;
    focusAfter.current = null;
    if (target.isConnected) target.focus();
  }, [asking]);

  if (!root) return <Notice>{t("Open a vault to connect calendar accounts.")}</Notice>;
  const copy = overview?.vault_copy ?? false;
  return (
    <DesignSystemScope className="calendar-accounts" role="group" aria-label={t("Calendar accounts")}>
      <p className="mds-hint calendar-accounts-note">
        {t(
          "Two-way sync between Mosaic's calendar and your calendar accounts. Connecting imports nothing: you choose which calendars sync. Accounts belong to the open vault; passwords and sign-ins stay in your macOS Keychain.",
        )}
      </p>
      {copy && overview && (
        <Notice tone="warning">
          {sentence(overview.vault_copy_message)}{" "}
          <Button variant="secondary" disabled={busy} onClick={() => void run(() => calendarSync.adoptVault())}>
            {t("Sync from this copy")}
          </Button>
        </Notice>
      )}
      {error && !asking && <Notice tone="error">{error}</Notice>}
      {notice && (
        <Notice tone="warning">
          {notice}{" "}
          <Button onClick={() => setNotice(null)} aria-label={t("Dismiss this notice")}>
            {t("OK")}
          </Button>
        </Notice>
      )}
      <SettingsGroup title={t("Accounts")} description={t("This vault")}>
        {overview && overview.accounts.length === 0 && (
          <p className="mds-hint">{t("No calendar account is connected to this vault.")}</p>
        )}
        {!overview && !error && (
          <p className="mds-hint" role="status">
            {t("Loading calendar accounts…")}
          </p>
        )}
        {overview?.accounts.map((account) => {
          const signIn = signInOf(overview.kinds, account),
            status = accountStatus(account, signIn),
            kindName = overview.kinds.find((kind) => kind.id === account.kind)?.name ?? account.kind,
            unsendable = unsendableCount(account, kindName);
          return (
            <article key={account.id} className="calendar-account" aria-label={account.name}>
              <header>
                <div className="calendar-account-title">
                  <h4
                    tabIndex={-1}
                    ref={(node) => {
                      if (node) headings.current.set(account.id, node);
                      else headings.current.delete(account.id);
                    }}
                  >
                    {account.name}
                  </h4>
                  <span className="mds-hint">
                    {kindName}
                    {account.user && account.user !== account.name ? ` · ${account.user}` : ""}
                  </span>
                </div>
                <Badge data-tone={status.tone}>{status.label}</Badge>
              </header>
              {status.detail && (
                <p className="calendar-account-status" data-tone={status.tone}>
                  {status.detail}
                </p>
              )}
              {status.core && (
                <p className="calendar-account-status" data-tone={status.tone} lang="en" data-untranslated>
                  {status.core}
                </p>
              )}
              {unsendable && (
                <p className="calendar-account-status" data-tone="warning">
                  {unsendable}
                </p>
              )}
              <div className="calendar-account-actions">
                {account.status === "needs_credentials" ? (
                  <Button
                    variant="secondary"
                    disabled={busy || copy}
                    onClick={(event) => reconnect(account, event.currentTarget)}
                  >
                    {t("Reconnect")}
                  </Button>
                ) : (
                  account.status !== "disabled" && (
                    <Button
                      variant="secondary"
                      disabled={busy || copy || account.running}
                      onClick={() => void run(() => calendarSync.now(account.id))}
                    >
                      {account.status === "needs_setup" ? t("Try now") : t("Sync now")}
                    </Button>
                  )
                )}
                <MenuButton
                  label={t("More")}
                  items={[
                    account.status === "disabled"
                      ? {
                          id: "resume",
                          label: t("Resume syncing"),
                          disabled: busy,
                          onSelect: () => void run(() => calendarSync.setAccountEnabled(account.id, true)),
                        }
                      : {
                          id: "pause",
                          label: t("Pause syncing"),
                          disabled: busy,
                          onSelect: () => void run(() => calendarSync.setAccountEnabled(account.id, false)),
                        },
                    {
                      id: "remove",
                      label: t("Remove account…"),
                      danger: true,
                      separatorBefore: true,
                      disabled: busy,
                      onSelect: (trigger) => ask({ kind: "remove", account }, trigger),
                    },
                  ]}
                />
              </div>
              <ul className="calendar-account-calendars" aria-label={t("Calendars of {name}", { name: account.name })}>
                {account.calendars.map((calendar) => (
                  <li key={calendar.id}>
                    <div className="calendar-account-calendar">
                      <i style={{ background: calendar.color ?? "var(--mds-accent)" }} aria-hidden="true" />
                      <div>
                        <strong>{calendar.name}</strong>
                        {calendar.server_read_only && <Badge>{t("Read-only")}</Badge>}
                        <p className="mds-hint">{calendarStatus(calendar)}</p>
                        {calendarStatusCore(calendar) && (
                          <p className="mds-hint" lang="en" data-untranslated>
                            {calendarStatusCore(calendar)}
                          </p>
                        )}
                      </div>
                      <Switch
                        label={t("Sync {name}", { name: calendar.name })}
                        checked={calendar.enabled}
                        disabled={busy || copy || calendar.missing}
                        onCheckedChange={(enabled, control) => toggle(calendar, enabled, control)}
                      />
                    </div>
                    {calendar.enabled && !calendar.server_read_only && (
                      <label className="calendar-account-readonly">
                        <input
                          type="checkbox"
                          checked={calendar.user_read_only}
                          disabled={busy || copy}
                          onChange={(event) =>
                            void run(() => calendarSync.setCalendar(calendar.id, { readOnly: event.target.checked }))
                          }
                        />{" "}
                        {t("Read-only in Mosaic: changes made here are not sent")}
                      </label>
                    )}
                    {calendar.enabled && !calendar.server_read_only && account.kind === "microsoft" && (
                      <p className="mds-hint calendar-account-readonly-note">{t(OUTLOOK_READ_ONLY)}</p>
                    )}
                    {calendar.needs_confirmation && (
                      <Notice tone="warning">
                        {t("{guardSentence} Nothing was deleted.", {
                          guardSentence: guardSentence(calendar.needs_confirmation, calendar.name),
                        })}{" "}
                        <Button
                          variant="secondary"
                          disabled={busy}
                          onClick={(event) => {
                            const waiting = calendar.needs_confirmation;
                            if (waiting)
                              ask(
                                {
                                  kind: "guard",
                                  calendar: calendar.id,
                                  at: waiting.at,
                                  deletions: waiting.deletions,
                                },
                                event.currentTarget,
                              );
                          }}
                        >
                          {t("Review…")}
                        </Button>
                      </Notice>
                    )}
                    {calendar.cannot_read_changes && (
                      <Notice tone="warning">
                        {t(
                          "The calendar server has refused several times to say what changed in “{name}”. Mosaic can list the whole calendar again instead.",
                          { name: calendar.name },
                        )}{" "}
                        <Button
                          variant="secondary"
                          disabled={busy || copy}
                          onClick={() => void run(() => calendarSync.relistCalendar(calendar.id))}
                        >
                          {t("List everything again")}
                        </Button>
                      </Notice>
                    )}
                  </li>
                ))}
              </ul>
            </article>
          );
        })}
        <div className="calendar-account-actions">
          <Button
            variant="secondary"
            disabled={!overview || busy || copy}
            onClick={(event) => ask({ kind: "add" }, event.currentTarget)}
          >
            {t("Add account…")}
          </Button>
          {!!overview?.accounts.length && (
            <Button disabled={busy || copy} onClick={() => void run(() => calendarSync.now())}>
              {t("Sync all now")}
            </Button>
          )}
        </div>
      </SettingsGroup>

      {conflicts.length > 0 && (
        <SettingsGroup
          title={t("Versions that sync replaced")}
          description={t("Mosaic kept what it had. Restore it, or dismiss it to keep the calendar account's version.")}
        >
          <ul className="calendar-account-conflicts" aria-label={t("Versions that sync replaced")}>
            {conflicts.map((conflict) => (
              <li key={conflict.id}>
                <div>
                  <strong>{conflict.local_title || tc("an event without a title", "(no title)")}</strong>
                  <span className="mds-hint">
                    {" "}
                    · {eventTime(conflict.local_start)}
                    {conflict.local_deleted && <> · {tc("after an event's time", "was in Trash")}</>}
                  </span>
                  <p className="mds-hint">
                    {conflictReason(conflict)}
                    {conflict.title !== conflict.local_title && (
                      <> {t("It is now called “{title}”.", { title: conflict.title })}</>
                    )}
                  </p>
                </div>
                <Button
                  variant="secondary"
                  disabled={busy}
                  aria-label={t("Restore Mosaic's version of {local_title}", { local_title: conflict.local_title })}
                  onClick={() => void run(() => calendarSync.restoreConflict(conflict.id))}
                >
                  {t("Restore")}
                </Button>
                <Button
                  disabled={busy}
                  aria-label={t("Dismiss Mosaic's version of {local_title}", { local_title: conflict.local_title })}
                  onClick={() => void run(() => calendarSync.dismissConflict(conflict.id))}
                >
                  {t("Dismiss")}
                </Button>
              </li>
            ))}
          </ul>
        </SettingsGroup>
      )}

      {overview?.google_client.client_id && (
        <SettingsGroup title={t("Google sign-in client")} description={t("App-wide")}>
          <p className="mds-hint">
            {tx(
              "Client id <code>{client_id}</code>.",
              { code: (text) => <code>{text}</code> },
              { client_id: overview.google_client.client_id },
            )}{" "}
            {overview.google_client.ready
              ? t("Its secret is in your Keychain.")
              : t(
                  "Its secret is not in this Mac's Keychain. Google accounts can't sign in until you set the client up again.",
                )}
          </p>
          {!overview.google_client.ready && (
            <Button
              variant="secondary"
              disabled={busy}
              onClick={(event) => ask({ kind: "client", account: null }, event.currentTarget)}
            >
              {t("Set up the client again…")}
            </Button>
          )}
          <Button disabled={busy} onClick={() => void run(() => calendarSync.forgetGoogleClient())}>
            {t("Forget this client")}
          </Button>
        </SettingsGroup>
      )}

      {overview?.microsoft_client.client_id && (
        <SettingsGroup title={t("Microsoft app registration")} description={t("App-wide")}>
          <p className="mds-hint">
            {tx(
              "Application (client) ID <code>{client_id}</code>, signing in to <code>{tenant}</code>. It has no secret.",
              { code: (text) => <code>{text}</code> },
              { client_id: overview.microsoft_client.client_id, tenant: overview.microsoft_client.tenant ?? "" },
            )}
          </p>
          <Button disabled={busy} onClick={() => void run(() => calendarSync.forgetMicrosoftClient())}>
            {t("Forget this registration")}
          </Button>
        </SettingsGroup>
      )}

      {!!overview?.accounts.length && (
        <SettingsGroup title={t("Recent sync activity")} description={t("What sync sent, changed or held back")}>
          {log === null ? (
            <Button
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  const entries = await calendarSync.log(null, 50);
                  if (current()) setLog(entries);
                })
              }
            >
              {t("Show recent activity")}
            </Button>
          ) : log.length === 0 ? (
            <p className="mds-hint">{t("Nothing yet. Events that are only added from an account are not listed.")}</p>
          ) : (
            <ul className="calendar-account-log" aria-label={t("Recent sync activity")}>
              {log.map((entry) => (
                <li key={entry.id}>
                  <span className="mds-hint">{when(entry.at)}</span>{" "}
                  {Object.hasOwn(LOG_WORDS, entry.action) ? t(LOG_WORDS[entry.action]) : entry.action}:{" "}
                  {entry.title || tc("an event without a title", "(no title)")}
                  {entry.result !== "ok" && <Badge>{entry.result}</Badge>}
                  {entry.detail && <span className="mds-hint"> · {entry.detail}</span>}
                </li>
              ))}
            </ul>
          )}
        </SettingsGroup>
      )}

      {asking?.kind === "add" && overview && (
        <AddAccountDialog overview={overview} onClose={close} onChanged={load} returnFocusRef={opener} />
      )}
      {asking?.kind === "client" && overview && (
        <AddAccountDialog
          overview={overview}
          clientOnly={{
            account: asking.account?.name ?? null,
            onReady: () => {
              const { account } = asking;
              close();
              // The client is there now: on to the sign-in the account was waiting for.
              if (account) reconnect({ ...account, needs_client: false }, opener.current);
            },
          }}
          onClose={close}
          onChanged={load}
          returnFocusRef={opener}
        />
      )}
      {asking?.kind === "enable" && (
        <Dialog
          open
          title={t("Sync “{name}”?", { name: asking.calendar.name })}
          description={t("This is what a first sync would bring in. Nothing has been imported yet.")}
          onClose={close}
          dismissible={!busy}
          returnFocusRef={opener}
          actions={
            <>
              <Button disabled={busy} onClick={close}>
                {t("Not now")}
              </Button>
              <Button
                variant="primary"
                disabled={busy}
                onClick={() => {
                  const { calendar } = asking;
                  close();
                  void switchOn(calendar);
                }}
              >
                {t("Switch on and sync")}
              </Button>
            </>
          }
        >
          {error && <Notice tone="error">{error}</Notice>}
          <Preview report={asking.report} calendar={asking.calendar.id} />
          {outlook(asking.calendar) && <p className="mds-hint">{t(OUTLOOK_READ_ONLY)}</p>}
        </Dialog>
      )}
      {shown && guarded && (trip || shown.gone || replaced) && (
        <Dialog
          open
          title={
            trip
              ? tn(trip.deletions, "{count} event would be deleted", "{count} events would be deleted")
              : t("No deletions are waiting")
          }
          description={trip ? guardSentence(trip, guarded.name) : undefined}
          onClose={close}
          dismissible={!busy}
          initialFocusRef={keep}
          returnFocusRef={opener}
          actions={
            <>
              {trip && (
                <Button
                  variant="danger"
                  disabled={busy}
                  onClick={async () => {
                    // A click on its way when the numbers changed is not an answer to them.
                    if (replaced || (shown.changed !== undefined && Date.now() - shown.changed < GUARD_SETTLE_MS))
                      return;
                    // The report that is on the screen is named; the host refuses any other, and
                    // the dialog then shows what waits now.
                    const { calendar, at, deletions } = shown;
                    if (!(await run(() => calendarSync.confirmDeletions(calendar, at, deletions)))) return;
                    // "Review…" goes with the deletions it was for: focus goes to the account's card.
                    const owner = overview?.accounts.find((account) =>
                      account.calendars.some((item) => item.id === calendar),
                    );
                    focusAfter.current = (owner && headings.current.get(owner.id)) ?? null;
                    close();
                  }}
                >
                  {guardAction(trip)}
                </Button>
              )}
              <Button ref={keep} variant="primary" disabled={busy} onClick={close}>
                {trip ? t("Keep the events") : t("Close")}
              </Button>
            </>
          }
        >
          {error && <Notice tone="error">{error}</Notice>}
          {/* There from the start, so that each change of the numbers is announced: focus stays on
              "Keep the events", and a region that appears with its text may not be read out. */}
          <div role="status" aria-atomic="true">
            {!error && (replaced || shown.changed !== undefined) && (
              <div className="mds-notice mds-notice--warning">
                {trip
                  ? tn(
                      trip.deletions,
                      "The deletions waiting changed while you were looking at them. Nothing was deleted. These are the ones waiting now: {count} event.",
                      "The deletions waiting changed while you were looking at them. Nothing was deleted. These are the ones waiting now: {count} events.",
                    )
                  : t("The deletions you were looking at are no longer waiting. Nothing was deleted.")}
              </div>
            )}
          </div>
          {trip && (
            <>
              <p>
                {t(
                  "Nothing has been deleted. Mosaic stopped because this is an unusually large part of the calendar. If you did not expect it, keep the events and look at the calendar account first: they stay held back until you decide.",
                )}
              </p>
              {/* Always in full, in the dialog's own body: the core sends at most 20 titles and
                  "and N more" says the rest, so nothing about to be deleted is out of sight in a
                  box of its own, or folded away, while the confirm button is there. */}
              <ul className="calendar-account-guard" aria-label={t("Events that would be deleted")}>
                {trip.titles.map((title, index) => (
                  <li key={`${title}:${index}`}>{title || tc("an event without a title", "(no title)")}</li>
                ))}
                {trip.deletions > trip.titles.length && (
                  <li className="mds-hint">
                    {tn(trip.deletions - trip.titles.length, "and {count} more", "and {count} more")}
                  </li>
                )}
              </ul>
            </>
          )}
        </Dialog>
      )}
      {asking?.kind === "remove" && (
        <Dialog
          open
          title={t("Remove {name}?", { name: asking.account.name })}
          description={t(
            REMOVING[asking.account.kind] ??
              (signInOf(overview?.kinds ?? [], asking.account) === "browser" ? REMOVING.browser : REMOVING.password),
          )}
          onClose={close}
          dismissible={!busy}
          returnFocusRef={opener}
          actions={
            <>
              <Button disabled={busy} onClick={close}>
                {t("Cancel")}
              </Button>
              <Button variant="danger" disabled={busy} onClick={() => remove(asking.account)}>
                {busy ? t("Removing…") : t("Remove account")}
              </Button>
            </>
          }
        >
          {error && <Notice tone="error">{error}</Notice>}
          <fieldset className="calendar-account-choice" disabled={busy}>
            <legend>{t("Its events in Mosaic")}</legend>
            <label>
              <input type="radio" name="calendar-account-events" checked={!trash} onChange={() => setTrash(false)} />{" "}
              {t("Keep them, as events of this vault only")}
            </label>
            <label>
              <input type="radio" name="calendar-account-events" checked={trash} onChange={() => setTrash(true)} />{" "}
              {t("Move them to Mosaic's Trash")}
            </label>
          </fieldset>
        </Dialog>
      )}
      {asking?.kind === "password" && (
        <Dialog
          open
          title={t("Password for {name}", { name: asking.account.name })}
          description={t(
            "{sentence} The app password you enter goes to your macOS Keychain; the account's calendars and events stay as they are.",
            {
              // The core's reason is English; another language gives the reason for the kind.
              sentence: sentence(
                (activeLanguage() === "en" ? asking.account.status_detail : null) ??
                  tc("why a calendar account needs its password", "the calendar server refused the sign-in"),
              ),
            },
          )}
          onClose={close}
          dismissible={!busy}
          returnFocusRef={opener}
          actions={
            <>
              <Button disabled={busy} onClick={close}>
                {t("Cancel")}
              </Button>
              <Button variant="primary" type="submit" form={passwordForm} disabled={busy || !password}>
                {busy ? t("Checking…") : t("Save and sync")}
              </Button>
            </>
          }
        >
          <form id={passwordForm} onSubmit={(event) => savePassword(event, asking.account)}>
            {error && <Notice tone="error">{error}</Notice>}
            <TextField
              label={t("App password")}
              type="password"
              value={password}
              autoComplete="off"
              autoFocus
              onChange={(event) => setPassword(event.target.value)}
            />
          </form>
        </Dialog>
      )}
      {asking?.kind === "reauthorize" && (
        <Dialog
          open
          title={t("Waiting for your browser")}
          description={
            asking.account.kind === "microsoft"
              ? t("Sign in to {value} on Microsoft's page, then come back here.", {
                  value: asking.account.user || asking.account.name,
                })
              : t("Sign in to {value} on Google's page, then come back here.", {
                  value: asking.account.user || asking.account.name,
                })
          }
          onClose={close}
          dismissible={false}
          returnFocusRef={opener}
          actions={
            <Button variant="secondary" autoFocus onClick={() => void calendarSync.cancelSignIn()}>
              {t("Cancel sign-in")}
            </Button>
          }
        >
          <div role="status">
            <p>{t("Mosaic waits up to five minutes. The account's calendars and events stay as they are.")}</p>
            <p>
              {asking.account.kind === "microsoft"
                ? t(
                    "If Microsoft says “Need admin approval”, your organisation's administrator has to approve the app first; Mosaic can't get past that page. Cancel ends the wait.",
                  )
                : t(
                    "If the page in your browser says that the app is blocked or not allowed, Google doesn't tell Mosaic. Press Cancel: the wait ends and nothing changes.",
                  )}
            </p>
          </div>
        </Dialog>
      )}
    </DesignSystemScope>
  );
}

/** What removing an account does and does not undo outside Mosaic, by kind, then by how the
 *  account signs in. */
const REMOVING: Record<string, MessageKey> = {
  browser: msg(
    "Mosaic stops syncing this account, asks its service to end Mosaic's access and deletes the sign-in from your Keychain. Nothing changes in the calendars on the server.",
  ),
  password: msg(
    "Mosaic stops syncing this account and deletes its app password from your Keychain. The app password still works at your provider until you revoke it there, where you made it. Nothing changes in the calendars on the server.",
  ),
  google: msg(
    "Mosaic stops syncing this account, asks Google to end its access and deletes the sign-in from your Keychain. The Google sign-in client stays, with its secret in your Keychain, until you choose Forget this client. Nothing changes in the calendars on the server.",
  ),
  // Microsoft has no way for an app to end its own access (docs/CALENDAR_SYNC.md, A26).
  microsoft: msg(
    "Mosaic stops syncing this account and deletes its sign-in from your Keychain. Microsoft has no way for an app to end its own access: Microsoft keeps Mosaic's permission until you remove it on your Microsoft account's privacy page (personal accounts) or in My Apps (work or school). The app registration stays in Settings until you choose Forget this registration. Nothing changes in the calendars on the server.",
  ),
};

const LOG_WORDS: Record<string, MessageKey> = {
  push_create: msg("Added to the account"),
  push_update: msg("Changed in the account"),
  push_delete: msg("Deleted from the account"),
  pull_update: msg("Changed from the account"),
  pull_delete: msg("Moved to Trash"),
  pull_restore: msg("Brought back from Trash"),
  conflict: msg("Replaced a version kept to restore"),
  guard: msg("Held back deletions"),
  calendar: msg("Calendar"),
  account: msg("Account"),
};

function Preview({ report, calendar }: { report: SyncReport | null; calendar: string }) {
  const found = report?.calendars.find((item) => item.calendar_id === calendar);
  if (!found)
    return <p className="mds-hint">{t("Mosaic couldn't look into the calendar. You can still switch it on.")}</p>;
  const added = found.changes.filter((change) => change.action === "pull_create");
  return (
    <>
      <p>{found.error ? sentence(found.error) : additions(added.length)}</p>
      {added.length > 0 && (
        <ul className="calendar-account-guard" aria-label={t("Events that would be added")}>
          {added.slice(0, 8).map((change, index) => (
            <li key={`${change.title}:${change.event_time}:${index}`}>
              {change.title || tc("an event without a title", "(no title)")}
              <span className="mds-hint"> · {eventTime(change.event_time)}</span>
            </li>
          ))}
          {added.length > 8 && (
            <li className="mds-hint">{tn(added.length - 8, "and {count} more", "and {count} more")}</li>
          )}
        </ul>
      )}
    </>
  );
}
