import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode, type RefObject } from "react";
import { Button, Dialog, Notice, Select, TextArea, TextField } from "../../design-system/components";
import {
  calendarSync,
  type SyncAccountKind,
  type SyncAccountView,
  type SyncOverview,
  type SyncReport,
} from "../../ipc/calendarSync";
import { errorMessage } from "../../ipc/types";
import { DesignSystemScope } from "../DesignSystemScope";
import { viewerZone } from "../planner/zonedTime";
import { additions, eventTime, sentence } from "./words";

type Step =
  | { at: "kind" }
  | { at: "password"; kind: SyncAccountKind }
  | { at: "client" }
  | { at: "google" }
  | { at: "waiting" }
  | { at: "calendars"; account: SyncAccountView; report: SyncReport | null; chosen: string[] };

/** What the owner sets up at Google, once (docs/CALENDAR_SYNC.md). */
const GOOGLE_STEPS = [
  "At console.cloud.google.com, make a project (or pick one).",
  "Under “APIs & Services”, open the Library and enable both the “CalDAV API” and the “Google Calendar API”. It is not verified which of the two Google requires; enabling both costs nothing.",
  "Set up the OAuth consent screen: user type “External”, an app name and your address.",
  "Under “Data access”, choose “Add or remove scopes” and add https://www.googleapis.com/auth/calendar. If the list doesn't offer it, paste it under “Manually add scopes”.",
  "Under “Clients”, create a client of type “Desktop app” and download its JSON file straight away: the secret is shown only then.",
  "Under “Audience”, set the publishing status to “In production” for your own use. If it stays in “Testing”, add your address as a test user and expect to sign in again every 7 days.",
];

/**
 * Adds a calendar account: its kind, the sign-in for that kind, then what a first sync would bring
 * in and which calendars to switch on. Nothing is imported before the last step is confirmed. A
 * password, a client file and a client secret are sent once and cleared from the form at once.
 */
export function AddAccountDialog({
  overview,
  clientOnly,
  onClose,
  onChanged,
  returnFocusRef,
}: {
  overview: SyncOverview;
  /**
   * Only the Google sign-in client is entered (again): this Mac's Keychain doesn't have it.
   * `account` names the account that waits for it; `onReady` is called once it is saved.
   */
  clientOnly?: { account: string | null; onReady(): void };
  onClose(): void;
  onChanged(): Promise<void>;
  returnFocusRef?: RefObject<HTMLElement | null>;
}) {
  const form = useId();
  const live = useRef(true),
    first = useRef<HTMLButtonElement>(null),
    lock = useRef(false),
    waiting = useRef(false);
  const [step, setStep] = useState<Step>(clientOnly ? { at: "client" } : { at: "kind" }),
    [busy, setBusy] = useState(false),
    [error, setError] = useState<string | null>(null),
    [clientReady, setClientReady] = useState(overview.google_client.ready);
  // The fields of the forms. The secret ones are emptied as soon as they are sent.
  const [preset, setPreset] = useState("icloud"),
    [name, setName] = useState(""),
    [server, setServer] = useState(""),
    [username, setUsername] = useState(""),
    [password, setPassword] = useState(""),
    [address, setAddress] = useState(""),
    [clientFile, setClientFile] = useState(""),
    [clientId, setClientId] = useState(""),
    [clientSecret, setClientSecret] = useState("");
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
      // Closing while the browser is open ends the wait: nothing stays listening.
      if (waiting.current) void calendarSync.cancelSignIn();
    };
  }, []);

  /** Runs one request of the flow: one at a time, with its failure shown as a sentence. */
  const run = async (action: () => Promise<void>) => {
    // A ref, not the `busy` state: two submits before the next render both see the old state.
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (reason) {
      if (live.current) setError(sentence(errorMessage(reason)));
    } finally {
      lock.current = false;
      if (live.current) setBusy(false);
    }
  };
  /** The account exists now, with every calendar off: show what switching each on would bring. */
  const connected = async (account: SyncAccountView) => {
    await onChanged();
    let report: SyncReport | null = null;
    try {
      report = await calendarSync.preview(
        account.id,
        account.calendars.map((calendar) => calendar.id),
      );
    } catch (reason) {
      if (live.current) setError(sentence(errorMessage(reason)));
    }
    if (live.current) setStep({ at: "calendars", account, report, chosen: [] });
  };
  const choose = (kind: SyncAccountKind) => {
    setError(null);
    if (kind.sign_in === "password") {
      const start = kind.presets[0];
      setPreset(start?.id ?? "");
      setServer(start?.server ?? "");
      setStep({ at: "password", kind });
    } else setStep({ at: clientReady ? "google" : "client" });
  };
  const connectPassword = () => {
    const secret = password;
    setPassword("");
    return run(async () =>
      connected(await calendarSync.connectCaldav({ name, server, username, password: secret, timezone: viewerZone() })),
    );
  };
  const saveClient = (client: { file: string } | { clientId: string; clientSecret: string }) => {
    setClientFile("");
    setClientSecret("");
    return run(async () => {
      const saved = await calendarSync.saveGoogleClient(client);
      if (!live.current) return;
      setClientId("");
      setClientReady(saved.ready);
      if (!saved.ready) return;
      if (clientOnly) {
        await onChanged();
        if (live.current) clientOnly.onReady();
      } else setStep({ at: "google" });
    });
  };
  const signIn = () =>
    run(async () => {
      setStep({ at: "waiting" });
      waiting.current = true;
      try {
        const account = await calendarSync.signInGoogle({ name, address, timezone: viewerZone() });
        waiting.current = false;
        if (live.current) await connected(account);
      } catch (reason) {
        waiting.current = false;
        if (live.current) setStep({ at: "google" });
        throw reason;
      }
    });
  const switchOn = (chosen: string[]) =>
    run(async () => {
      for (const id of chosen) await calendarSync.setCalendar(id, { enabled: true });
      await onChanged();
      if (live.current) onClose();
    });

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (step.at === "password") void connectPassword();
    else if (step.at === "client")
      void saveClient(clientFile.trim() ? { file: clientFile } : { clientId, clientSecret });
    else if (step.at === "google") void signIn();
    else if (step.at === "calendars") void switchOn(step.chosen);
  };
  const back = (
    <Button
      disabled={busy}
      onClick={() => {
        setError(null);
        // Nothing secret waits in a form the person has left.
        setPassword("");
        setClientFile("");
        setClientSecret("");
        setStep({ at: "kind" });
      }}
    >
      Back
    </Button>
  );
  const cancel = (
    <Button disabled={busy} onClick={onClose}>
      Cancel
    </Button>
  );

  let title = "Add a calendar account",
    description: string | undefined = "Choose where the calendars are.",
    body: ReactNode,
    actions: ReactNode = cancel;
  if (step.at === "kind") {
    body = (
      <div className="calendar-account-kinds" role="group" aria-label="Kind of account">
        {overview.kinds.map((kind, index) => (
          <Button key={kind.id} ref={index === 0 ? first : undefined} variant="secondary" onClick={() => choose(kind)}>
            <strong>{kind.name}</strong>
            <span>{kind.description}</span>
          </Button>
        ))}
      </div>
    );
  } else if (step.at === "password") {
    const chosen = step.kind.presets.find((item) => item.id === preset);
    title = `Connect a ${step.kind.name} account`;
    description = "Mosaic keeps the password in your macOS Keychain and nowhere else.";
    body = (
      <>
        {step.kind.presets.length > 0 && (
          <Select
            label="Service"
            value={preset}
            autoFocus
            onChange={(event) => {
              setPreset(event.target.value);
              setServer(step.kind.presets.find((item) => item.id === event.target.value)?.server ?? "");
            }}
          >
            {step.kind.presets.map((item) => (
              <option key={item.id} value={item.id}>
                {item.name}
              </option>
            ))}
          </Select>
        )}
        <TextField
          label="Server address"
          value={server}
          placeholder="https://"
          autoComplete="off"
          spellCheck={false}
          required
          onChange={(event) => setServer(event.target.value)}
        />
        <TextField
          label="User name"
          value={username}
          hint={chosen?.user_hint}
          autoComplete="off"
          spellCheck={false}
          required
          onChange={(event) => setUsername(event.target.value)}
        />
        <TextField
          label="App password"
          type="password"
          value={password}
          hint={chosen?.password_hint}
          autoComplete="off"
          required
          onChange={(event) => setPassword(event.target.value)}
        />
        <TextField label="Name in Mosaic (optional)" value={name} onChange={(event) => setName(event.target.value)} />
      </>
    );
    actions = (
      <>
        {cancel}
        {back}
        <Button
          variant="primary"
          type="submit"
          form={form}
          disabled={busy || !server.trim() || !username.trim() || !password}
        >
          {busy ? "Connecting…" : "Connect"}
        </Button>
      </>
    );
  } else if (step.at === "client") {
    title = clientOnly ? "Set up the Google sign-in client again" : "Set up Google sign-in";
    description = clientOnly
      ? `This Mac's Keychain doesn't have the secret of your Google sign-in client${clientOnly.account ? `, which ${clientOnly.account} needs to sign in again` : ""}. Give Mosaic the client's file again: the one you downloaded when you made the client, or a new one from the same Google Cloud project.`
      : "Mosaic has no Google client of its own. You make one, once, in your own Google Cloud project, and give Mosaic its file.";
    body = (
      <>
        {clientOnly ? (
          <p className="mds-hint">
            If you no longer have the file, make a new “Desktop app” client in the same Google Cloud project (under
            “Clients”) and download its file. Accounts, calendars and events in Mosaic stay as they are.
          </p>
        ) : (
          <>
            <ol className="calendar-account-steps">
              {GOOGLE_STEPS.map((text) => (
                <li key={text}>{text}</li>
              ))}
            </ol>
            <p className="mds-hint">
              These steps were written without access to Google's console and may not match it word for word.
            </p>
          </>
        )}
        <div className="calendar-account-file">
          <label className="mds-button mds-button--secondary">
            Choose the downloaded file…
            <input
              type="file"
              accept="application/json,.json"
              autoFocus
              disabled={busy}
              onChange={(event) => {
                const file = event.target.files?.[0];
                // The file is read and sent at once; it is never kept in the form.
                event.target.value = "";
                if (file) void file.text().then((text) => saveClient({ file: text }));
              }}
            />
          </label>
        </div>
        <TextArea
          label="Or paste the file's contents"
          rows={3}
          value={clientFile}
          autoComplete="off"
          spellCheck={false}
          onChange={(event) => setClientFile(event.target.value)}
        />
        <details className="calendar-account-typed">
          <summary>Enter the client id and secret instead</summary>
          <TextField
            label="Client id"
            value={clientId}
            autoComplete="off"
            spellCheck={false}
            onChange={(event) => setClientId(event.target.value)}
          />
          <TextField
            label="Client secret"
            type="password"
            value={clientSecret}
            autoComplete="off"
            onChange={(event) => setClientSecret(event.target.value)}
          />
        </details>
      </>
    );
    actions = (
      <>
        {cancel}
        {!clientOnly && back}
        <Button
          variant="primary"
          type="submit"
          form={form}
          disabled={busy || !(clientFile.trim() || (clientId.trim() && clientSecret.trim()))}
        >
          {busy ? "Saving…" : "Save client"}
        </Button>
      </>
    );
  } else if (step.at === "google") {
    title = "Sign in with Google";
    description =
      "Your browser opens Google's sign-in page. Google is expected to show an “unverified app” page first: choose Advanced, then continue.";
    body = (
      <>
        <TextField
          label="Google address"
          type="email"
          value={address}
          placeholder="you@gmail.com"
          hint="The address of the Google account whose calendars you want."
          autoComplete="off"
          spellCheck={false}
          autoFocus
          required
          onChange={(event) => setAddress(event.target.value)}
        />
        <TextField label="Name in Mosaic (optional)" value={name} onChange={(event) => setName(event.target.value)} />
      </>
    );
    actions = (
      <>
        {cancel}
        {back}
        <Button variant="primary" type="submit" form={form} disabled={busy || !address.trim()}>
          Sign in with Google
        </Button>
      </>
    );
  } else if (step.at === "waiting") {
    title = "Waiting for your browser";
    description = "Finish signing in on Google's page, then come back here.";
    body = (
      <div className="calendar-account-waiting" role="status">
        <p>Mosaic waits up to five minutes and connects the account as soon as Google sends you back.</p>
        <p>
          If the page in your browser says that the app is blocked or not allowed (an administrator of a Google
          Workspace can do that), Google doesn't tell Mosaic. Press Cancel: the wait ends and nothing is connected.
        </p>
      </div>
    );
    actions = (
      <Button variant="secondary" autoFocus onClick={() => void calendarSync.cancelSignIn()}>
        Cancel sign-in
      </Button>
    );
  } else {
    const { account, report, chosen } = step;
    title = "Choose calendars to sync";
    description = `${account.name} is connected. Nothing has been imported yet: this is what a first sync would bring in.`;
    body = (
      <ul className="calendar-account-preview" aria-label="Calendars of the account">
        {account.calendars.map((calendar) => {
          const changes = report?.calendars.find((item) => item.calendar_id === calendar.id)?.changes ?? null,
            added = changes?.filter((change) => change.action === "pull_create") ?? [];
          return (
            <li key={calendar.id}>
              <label>
                <input
                  type="checkbox"
                  checked={chosen.includes(calendar.id)}
                  disabled={busy}
                  onChange={(event) =>
                    setStep({
                      ...step,
                      chosen: event.target.checked
                        ? [...chosen, calendar.id]
                        : chosen.filter((id) => id !== calendar.id),
                    })
                  }
                />
                <span>
                  <strong>{calendar.name}</strong>
                  {calendar.server_read_only && " (read-only: this account can't change it)"}
                </span>
              </label>
              <p className="mds-hint">{changes ? additions(added.length) : "Mosaic couldn't look into it yet."}</p>
              {added.length > 0 && (
                <ul className="calendar-account-preview-events">
                  {added.slice(0, 5).map((change, index) => (
                    <li key={`${change.title}:${change.event_time}:${index}`}>
                      {change.title || "(no title)"}
                      <span className="mds-hint"> · {eventTime(change.event_time)}</span>
                    </li>
                  ))}
                  {added.length > 5 && <li className="mds-hint">and {added.length - 5} more</li>}
                </ul>
              )}
            </li>
          );
        })}
      </ul>
    );
    actions = (
      <>
        <Button disabled={busy} onClick={onClose}>
          Not now
        </Button>
        <Button variant="primary" type="submit" form={form} disabled={busy || !chosen.length}>
          {busy ? "Syncing…" : chosen.length === 1 ? "Sync 1 calendar" : `Sync ${chosen.length} calendars`}
        </Button>
      </>
    );
  }

  return (
    <DesignSystemScope className="calendar-accounts-dialog">
      <Dialog
        open
        size="wide"
        title={title}
        description={description}
        onClose={onClose}
        dismissible={!busy}
        initialFocusRef={first}
        returnFocusRef={returnFocusRef}
        actions={actions}
      >
        <form id={form} className="calendar-account-form" onSubmit={submit}>
          {error && <Notice tone="error">{error}</Notice>}
          {body}
        </form>
      </Dialog>
    </DesignSystemScope>
  );
}
