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
  accountStatus,
  signInOf,
  unsendableCount,
  additions,
  calendarStatus,
  conflictReason,
  eventTime,
  guardAction,
  guardSentence,
  sentence,
  when,
} from "./words";
import "./calendarAccounts.css";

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
  const passwordForm = useId(),
    guardList = useId();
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

  /** A calendar that has never synced is looked into first; the person then switches it on. */
  const toggle = (calendar: SyncCalendarView, enabled: boolean, from: HTMLElement) => {
    if (!enabled || calendar.last_sync_at) return void run(() => calendarSync.setCalendar(calendar.id, { enabled }));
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

  if (!root) return <Notice>Open a vault to connect calendar accounts.</Notice>;
  const copy = overview?.vault_copy ?? false;
  return (
    <DesignSystemScope className="calendar-accounts" role="group" aria-label="Calendar accounts">
      <p className="mds-hint calendar-accounts-note">
        Two-way sync between Mosaic's calendar and your calendar accounts. Connecting imports nothing: you choose which
        calendars sync. Accounts belong to the open vault; passwords and sign-ins stay in your macOS Keychain.
      </p>
      {copy && overview && (
        <Notice tone="warning">
          {sentence(overview.vault_copy_message)}{" "}
          <Button variant="secondary" disabled={busy} onClick={() => void run(() => calendarSync.adoptVault())}>
            Sync from this copy
          </Button>
        </Notice>
      )}
      {error && !asking && <Notice tone="error">{error}</Notice>}
      {notice && (
        <Notice tone="warning">
          {notice}{" "}
          <Button onClick={() => setNotice(null)} aria-label="Dismiss this notice">
            OK
          </Button>
        </Notice>
      )}
      <SettingsGroup title="Accounts" description="This vault">
        {overview && overview.accounts.length === 0 && (
          <p className="mds-hint">No calendar account is connected to this vault.</p>
        )}
        {!overview && !error && (
          <p className="mds-hint" role="status">
            Loading calendar accounts…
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
                    Reconnect
                  </Button>
                ) : (
                  account.status !== "disabled" && (
                    <Button
                      variant="secondary"
                      disabled={busy || copy || account.running}
                      onClick={() => void run(() => calendarSync.now(account.id))}
                    >
                      {account.status === "needs_setup" ? "Try now" : "Sync now"}
                    </Button>
                  )
                )}
                <MenuButton
                  label="More"
                  items={[
                    account.status === "disabled"
                      ? {
                          id: "resume",
                          label: "Resume syncing",
                          disabled: busy,
                          onSelect: () => void run(() => calendarSync.setAccountEnabled(account.id, true)),
                        }
                      : {
                          id: "pause",
                          label: "Pause syncing",
                          disabled: busy,
                          onSelect: () => void run(() => calendarSync.setAccountEnabled(account.id, false)),
                        },
                    {
                      id: "remove",
                      label: "Remove account…",
                      danger: true,
                      separatorBefore: true,
                      disabled: busy,
                      onSelect: (trigger) => ask({ kind: "remove", account }, trigger),
                    },
                  ]}
                />
              </div>
              <ul className="calendar-account-calendars" aria-label={`Calendars of ${account.name}`}>
                {account.calendars.map((calendar) => (
                  <li key={calendar.id}>
                    <div className="calendar-account-calendar">
                      <i style={{ background: calendar.color ?? "var(--mds-accent)" }} aria-hidden="true" />
                      <div>
                        <strong>{calendar.name}</strong>
                        {calendar.server_read_only && <Badge>Read-only</Badge>}
                        <p className="mds-hint">{calendarStatus(calendar)}</p>
                      </div>
                      <Switch
                        label={`Sync ${calendar.name}`}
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
                        Read-only in Mosaic: changes made here are not sent
                      </label>
                    )}
                    {calendar.needs_confirmation && (
                      <Notice tone="warning">
                        {guardSentence(calendar.needs_confirmation, calendar.name)} Nothing was deleted.{" "}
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
                          Review…
                        </Button>
                      </Notice>
                    )}
                    {calendar.cannot_read_changes && (
                      <Notice tone="warning">
                        The calendar server has refused several times to say what changed in “{calendar.name}”. Mosaic
                        can list the whole calendar again instead.{" "}
                        <Button
                          variant="secondary"
                          disabled={busy || copy}
                          onClick={() => void run(() => calendarSync.relistCalendar(calendar.id))}
                        >
                          List everything again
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
            Add account…
          </Button>
          {!!overview?.accounts.length && (
            <Button disabled={busy || copy} onClick={() => void run(() => calendarSync.now())}>
              Sync all now
            </Button>
          )}
        </div>
      </SettingsGroup>

      {conflicts.length > 0 && (
        <SettingsGroup
          title="Versions that sync replaced"
          description="Mosaic kept what it had. Restore it, or dismiss it to keep the calendar account's version."
        >
          <ul className="calendar-account-conflicts" aria-label="Versions that sync replaced">
            {conflicts.map((conflict) => (
              <li key={conflict.id}>
                <div>
                  <strong>{conflict.local_title || "(no title)"}</strong>
                  <span className="mds-hint">
                    {" "}
                    · {eventTime(conflict.local_start)}
                    {conflict.local_deleted ? " · was in Trash" : ""}
                  </span>
                  <p className="mds-hint">
                    {conflictReason(conflict)}
                    {conflict.title !== conflict.local_title ? ` It is now called “${conflict.title}”.` : ""}
                  </p>
                </div>
                <Button
                  variant="secondary"
                  disabled={busy}
                  aria-label={`Restore Mosaic's version of ${conflict.local_title}`}
                  onClick={() => void run(() => calendarSync.restoreConflict(conflict.id))}
                >
                  Restore
                </Button>
                <Button
                  disabled={busy}
                  aria-label={`Dismiss Mosaic's version of ${conflict.local_title}`}
                  onClick={() => void run(() => calendarSync.dismissConflict(conflict.id))}
                >
                  Dismiss
                </Button>
              </li>
            ))}
          </ul>
        </SettingsGroup>
      )}

      {overview?.google_client.client_id && (
        <SettingsGroup title="Google sign-in client" description="App-wide">
          <p className="mds-hint">
            Client id <code>{overview.google_client.client_id}</code>.{" "}
            {overview.google_client.ready
              ? "Its secret is in your Keychain."
              : "Its secret is not in this Mac's Keychain. Google accounts can't sign in until you set the client up again."}
          </p>
          {!overview.google_client.ready && (
            <Button
              variant="secondary"
              disabled={busy}
              onClick={(event) => ask({ kind: "client", account: null }, event.currentTarget)}
            >
              Set up the client again…
            </Button>
          )}
          <Button disabled={busy} onClick={() => void run(() => calendarSync.forgetGoogleClient())}>
            Forget this client
          </Button>
        </SettingsGroup>
      )}

      {!!overview?.accounts.length && (
        <SettingsGroup title="Recent sync activity" description="What sync sent, changed or held back">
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
              Show recent activity
            </Button>
          ) : log.length === 0 ? (
            <p className="mds-hint">Nothing yet. Events that are only added from an account are not listed.</p>
          ) : (
            <ul className="calendar-account-log" aria-label="Recent sync activity">
              {log.map((entry) => (
                <li key={entry.id}>
                  <span className="mds-hint">{when(entry.at)}</span> {LOG_WORDS[entry.action] ?? entry.action}:{" "}
                  {entry.title || "(no title)"}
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
          title={`Sync “${asking.calendar.name}”?`}
          description="This is what a first sync would bring in. Nothing has been imported yet."
          onClose={close}
          dismissible={!busy}
          returnFocusRef={opener}
          actions={
            <>
              <Button disabled={busy} onClick={close}>
                Not now
              </Button>
              <Button
                variant="primary"
                disabled={busy}
                onClick={() => {
                  const id = asking.calendar.id;
                  close();
                  void run(() => calendarSync.setCalendar(id, { enabled: true }));
                }}
              >
                Switch on and sync
              </Button>
            </>
          }
        >
          {error && <Notice tone="error">{error}</Notice>}
          <Preview report={asking.report} calendar={asking.calendar.id} />
        </Dialog>
      )}
      {shown && guarded && (trip || shown.gone || replaced) && (
        <Dialog
          open
          title={
            trip
              ? `${trip.deletions} ${trip.deletions === 1 ? "event" : "events"} would be deleted`
              : "No deletions are waiting"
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
                {trip ? "Keep the events" : "Close"}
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
                  ? `The deletions waiting changed while you were looking at them. Nothing was deleted. These are the ones waiting now: ${trip.deletions} ${trip.deletions === 1 ? "event" : "events"}.`
                  : "The deletions you were looking at are no longer waiting. Nothing was deleted."}
              </div>
            )}
          </div>
          {trip && (
            <>
              <p>
                Nothing has been deleted. Mosaic stopped because this is an unusually large part of the calendar. If you
                did not expect it, keep the events and look at the calendar account first: they stay held back until you
                decide.
              </p>
              {/* A long list scrolls in its box. Its summary is the box's focusable part, so the
                  arrow keys scroll it from the keyboard without a tabindex on a list. */}
              <div className="calendar-account-guard">
                <details open>
                  <summary id={guardList}>Events that would be deleted</summary>
                  <ul aria-labelledby={guardList}>
                    {trip.titles.map((title, index) => (
                      <li key={`${title}:${index}`}>{title || "(no title)"}</li>
                    ))}
                    {trip.deletions > trip.titles.length && (
                      <li className="mds-hint">and {trip.deletions - trip.titles.length} more</li>
                    )}
                  </ul>
                </details>
              </div>
            </>
          )}
        </Dialog>
      )}
      {asking?.kind === "remove" && (
        <Dialog
          open
          title={`Remove ${asking.account.name}?`}
          description={
            REMOVING[asking.account.kind] ??
            (signInOf(overview?.kinds ?? [], asking.account) === "browser" ? REMOVING.browser : REMOVING.password)
          }
          onClose={close}
          dismissible={!busy}
          returnFocusRef={opener}
          actions={
            <>
              <Button disabled={busy} onClick={close}>
                Cancel
              </Button>
              <Button variant="danger" disabled={busy} onClick={() => remove(asking.account)}>
                {busy ? "Removing…" : "Remove account"}
              </Button>
            </>
          }
        >
          {error && <Notice tone="error">{error}</Notice>}
          <fieldset className="calendar-account-choice" disabled={busy}>
            <legend>Its events in Mosaic</legend>
            <label>
              <input type="radio" name="calendar-account-events" checked={!trash} onChange={() => setTrash(false)} />{" "}
              Keep them, as events of this vault only
            </label>
            <label>
              <input type="radio" name="calendar-account-events" checked={trash} onChange={() => setTrash(true)} /> Move
              them to Mosaic's Trash
            </label>
          </fieldset>
        </Dialog>
      )}
      {asking?.kind === "password" && (
        <Dialog
          open
          title={`Password for ${asking.account.name}`}
          description={`${sentence(asking.account.status_detail ?? "the calendar server refused the sign-in")} The app password you enter goes to your macOS Keychain; the account's calendars and events stay as they are.`}
          onClose={close}
          dismissible={!busy}
          returnFocusRef={opener}
          actions={
            <>
              <Button disabled={busy} onClick={close}>
                Cancel
              </Button>
              <Button variant="primary" type="submit" form={passwordForm} disabled={busy || !password}>
                {busy ? "Checking…" : "Save and sync"}
              </Button>
            </>
          }
        >
          <form id={passwordForm} onSubmit={(event) => savePassword(event, asking.account)}>
            {error && <Notice tone="error">{error}</Notice>}
            <TextField
              label="App password"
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
          title="Waiting for your browser"
          description={`Sign in to ${asking.account.user || asking.account.name} on Google's page, then come back here.`}
          onClose={close}
          dismissible={false}
          returnFocusRef={opener}
          actions={
            <Button variant="secondary" autoFocus onClick={() => void calendarSync.cancelSignIn()}>
              Cancel sign-in
            </Button>
          }
        >
          <div role="status">
            <p>Mosaic waits up to five minutes. The account's calendars and events stay as they are.</p>
            <p>
              If the page in your browser says that the app is blocked or not allowed, Google doesn't tell Mosaic. Press
              Cancel: the wait ends and nothing changes.
            </p>
          </div>
        </Dialog>
      )}
    </DesignSystemScope>
  );
}

/** What removing an account does and does not undo outside Mosaic, by kind, then by how the
 *  account signs in. */
const REMOVING: Record<string, string> = {
  browser:
    "Mosaic stops syncing this account, asks its service to end Mosaic's access and deletes the sign-in from your Keychain. Nothing changes in the calendars on the server.",
  password:
    "Mosaic stops syncing this account and deletes its app password from your Keychain. The app password still works at your provider until you revoke it there, where you made it. Nothing changes in the calendars on the server.",
  google:
    "Mosaic stops syncing this account, asks Google to end its access and deletes the sign-in from your Keychain. The Google sign-in client stays, with its secret in your Keychain, until you choose Forget this client. Nothing changes in the calendars on the server.",
};

const LOG_WORDS: Record<string, string> = {
  push_create: "Added to the account",
  push_update: "Changed in the account",
  push_delete: "Deleted from the account",
  pull_update: "Changed from the account",
  pull_delete: "Moved to Trash",
  pull_restore: "Brought back from Trash",
  conflict: "Replaced a version kept to restore",
  guard: "Held back deletions",
  calendar: "Calendar",
  account: "Account",
};

function Preview({ report, calendar }: { report: SyncReport | null; calendar: string }) {
  const found = report?.calendars.find((item) => item.calendar_id === calendar);
  if (!found) return <p className="mds-hint">Mosaic couldn't look into the calendar. You can still switch it on.</p>;
  const added = found.changes.filter((change) => change.action === "pull_create");
  return (
    <>
      <p>{found.error ? sentence(found.error) : additions(added.length)}</p>
      {added.length > 0 && (
        <ul className="calendar-account-guard" aria-label="Events that would be added">
          {added.slice(0, 8).map((change, index) => (
            <li key={`${change.title}:${change.event_time}:${index}`}>
              {change.title || "(no title)"}
              <span className="mds-hint"> · {eventTime(change.event_time)}</span>
            </li>
          ))}
          {added.length > 8 && <li className="mds-hint">and {added.length - 8} more</li>}
        </ul>
      )}
    </>
  );
}
