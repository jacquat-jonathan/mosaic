import {
  lazy,
  Suspense,
  useEffect,
  useId,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
  type RefObject,
} from "react";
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
import { OUTLOOK_READ_ONLY, additions, choiceOf, eventTime, sentence, tenantOf, type TenantChoice } from "./words";
import { type MessageKey, msg, t, tc, tn } from "../../i18n";

type Step =
  | { at: "kind" }
  | { at: "password"; kind: SyncAccountKind }
  | { at: "client" }
  | { at: "google" }
  | { at: "microsoft" }
  | { at: "waiting"; via: "google" | "microsoft" }
  | { at: "calendars"; account: SyncAccountView; report: SyncReport | null; chosen: string[] };

/** The Microsoft registration form and its Entra steps: a chunk of its own, loaded when chosen. */
const MicrosoftSetup = lazy(() => import("./MicrosoftSetup"));

/** What the owner sets up at Google, once (docs/CALENDAR_SYNC.md). */
const GOOGLE_STEPS: MessageKey[] = [
  msg("At console.cloud.google.com, make a project (or pick one)."),
  msg(
    "Under “APIs & Services”, open the Library and enable both the “CalDAV API” and the “Google Calendar API”. It is not verified which of the two Google requires; enabling both costs nothing.",
  ),
  msg("Set up the OAuth consent screen: user type “External”, an app name and your address."),
  msg(
    "Under “Data access”, choose “Add or remove scopes” and add https://www.googleapis.com/auth/calendar. If the list doesn't offer it, paste it under “Manually add scopes”.",
  ),
  msg(
    "Under “Clients”, create a client of type “Desktop app” and download its JSON file straight away: the secret is shown only then.",
  ),
  msg(
    "Under “Audience”, set the publishing status to “In production” for your own use. If it stays in “Testing”, add your address as a test user and expect to sign in again every 7 days.",
  ),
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
  // The Microsoft app registration: as Settings has it, and as the form has it now.
  const startTenant = choiceOf(overview.microsoft_client.tenant);
  const [registration, setRegistration] = useState(overview.microsoft_client),
    [microsoftId, setMicrosoftId] = useState(overview.microsoft_client.client_id ?? ""),
    [tenantChoice, setTenantChoice] = useState<TenantChoice>(startTenant.choice),
    [tenantId, setTenantId] = useState(startTenant.tenantId);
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
    } else if (kind.id === "microsoft") setStep({ at: "microsoft" });
    else setStep({ at: clientReady ? "google" : "client" });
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
      setStep({ at: "waiting", via: "google" });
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
  /** Saves the registration when the form changed it, then waits for the browser as for Google. */
  const signInMicrosoft = () =>
    run(async () => {
      const tenant = tenantOf(tenantChoice, tenantId);
      if (
        !registration.ready ||
        registration.client_id !== microsoftId.trim().toLowerCase() ||
        registration.tenant !== tenant.toLowerCase()
      ) {
        const saved = await calendarSync.saveMicrosoftClient({ clientId: microsoftId, tenant });
        if (!live.current) return;
        setRegistration(saved);
        await onChanged();
        if (!live.current) return;
      }
      setStep({ at: "waiting", via: "microsoft" });
      waiting.current = true;
      try {
        const account = await calendarSync.signInMicrosoft({ name, timezone: viewerZone() });
        waiting.current = false;
        if (live.current) await connected(account);
      } catch (reason) {
        waiting.current = false;
        if (live.current) setStep({ at: "microsoft" });
        throw reason;
      }
    });
  const switchOn = (account: SyncAccountView, chosen: string[]) =>
    run(async () => {
      // Outlook calendars start read-only in Mosaic until the owner's first run has passed.
      const readOnly = account.kind === "microsoft" ? true : undefined;
      for (const id of chosen) await calendarSync.setCalendar(id, { enabled: true, readOnly });
      await onChanged();
      if (live.current) onClose();
    });

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (step.at === "password") void connectPassword();
    else if (step.at === "client")
      void saveClient(clientFile.trim() ? { file: clientFile } : { clientId, clientSecret });
    else if (step.at === "google") void signIn();
    else if (step.at === "microsoft") void signInMicrosoft();
    else if (step.at === "calendars") void switchOn(step.account, step.chosen);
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
      {t("Back")}
    </Button>
  );
  const cancel = (
    <Button disabled={busy} onClick={onClose}>
      {t("Cancel")}
    </Button>
  );

  let title = t("Add a calendar account"),
    description: string | undefined = t("Choose where the calendars are."),
    body: ReactNode,
    actions: ReactNode = cancel;
  if (step.at === "kind") {
    body = (
      <div className="calendar-account-kinds" role="group" aria-label={t("Kind of account")}>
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
    title = t("Connect a {kind} account", { kind: step.kind.name });
    description = t("Mosaic keeps the password in your macOS Keychain and nowhere else.");
    body = (
      <>
        {step.kind.presets.length > 0 && (
          <Select
            label={t("Service")}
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
          label={t("Server address")}
          value={server}
          data-untranslated
          // i18n-ignore: the start of an address, not words
          placeholder="https://"
          autoComplete="off"
          spellCheck={false}
          required
          onChange={(event) => setServer(event.target.value)}
        />
        <TextField
          label={t("User name")}
          value={username}
          hint={chosen?.user_hint}
          autoComplete="off"
          spellCheck={false}
          required
          onChange={(event) => setUsername(event.target.value)}
        />
        <TextField
          label={t("App password")}
          type="password"
          value={password}
          hint={chosen?.password_hint}
          autoComplete="off"
          required
          onChange={(event) => setPassword(event.target.value)}
        />
        <TextField
          label={t("Name in Mosaic (optional)")}
          value={name}
          onChange={(event) => setName(event.target.value)}
        />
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
          {busy ? t("Connecting…") : t("Connect")}
        </Button>
      </>
    );
  } else if (step.at === "client") {
    title = clientOnly ? t("Set up the Google sign-in client again") : t("Set up Google sign-in");
    description = !clientOnly
      ? t(
          "Mosaic has no Google client of its own. You make one, once, in your own Google Cloud project, and give Mosaic its file.",
        )
      : clientOnly.account
        ? t(
            "This Mac's Keychain doesn't have the secret of your Google sign-in client, which {account} needs to sign in again. Give Mosaic the client's file again: the one you downloaded when you made the client, or a new one from the same Google Cloud project.",
            { account: clientOnly.account },
          )
        : t(
            "This Mac's Keychain doesn't have the secret of your Google sign-in client. Give Mosaic the client's file again: the one you downloaded when you made the client, or a new one from the same Google Cloud project.",
          );
    body = (
      <>
        {clientOnly ? (
          <p className="mds-hint">
            {t(
              "If you no longer have the file, make a new “Desktop app” client in the same Google Cloud project (under “Clients”) and download its file. Accounts, calendars and events in Mosaic stay as they are.",
            )}
          </p>
        ) : (
          <>
            <ol className="calendar-account-steps">
              {GOOGLE_STEPS.map((text) => (
                <li key={text}>{t(text)}</li>
              ))}
            </ol>
            <p className="mds-hint">
              {t("These steps were written without access to Google's console and may not match it word for word.")}
            </p>
          </>
        )}
        <div className="calendar-account-file">
          <label className="mds-button mds-button--secondary">
            {t("Choose the downloaded file…")}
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
          label={t("Or paste the file's contents")}
          rows={3}
          value={clientFile}
          autoComplete="off"
          spellCheck={false}
          onChange={(event) => setClientFile(event.target.value)}
        />
        <details className="calendar-account-typed">
          <summary>{t("Enter the client id and secret instead")}</summary>
          <TextField
            label={t("Client id")}
            value={clientId}
            autoComplete="off"
            spellCheck={false}
            onChange={(event) => setClientId(event.target.value)}
          />
          <TextField
            label={t("Client secret")}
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
          {busy ? t("Saving…") : t("Save client")}
        </Button>
      </>
    );
  } else if (step.at === "google") {
    title = t("Sign in with Google");
    description = t(
      "Your browser opens Google's sign-in page. Google is expected to show an “unverified app” page first: choose Advanced, then continue.",
    );
    body = (
      <>
        <TextField
          label={t("Google address")}
          type="email"
          value={address}
          data-untranslated
          // i18n-ignore: an example address, not words
          placeholder="you@gmail.com"
          hint={t("The address of the Google account whose calendars you want.")}
          autoComplete="off"
          spellCheck={false}
          autoFocus
          required
          onChange={(event) => setAddress(event.target.value)}
        />
        <TextField
          label={t("Name in Mosaic (optional)")}
          value={name}
          onChange={(event) => setName(event.target.value)}
        />
      </>
    );
    actions = (
      <>
        {cancel}
        {back}
        <Button variant="primary" type="submit" form={form} disabled={busy || !address.trim()}>
          {t("Sign in with Google")}
        </Button>
      </>
    );
  } else if (step.at === "microsoft") {
    title = t("Sign in with Microsoft");
    description = t(
      "Mosaic has no Microsoft app registration of its own. You make one, once, in Microsoft Entra, and give Mosaic its Application (client) ID. It has no secret.",
    );
    body = (
      <Suspense
        fallback={
          <p className="mds-hint" role="status">
            {t("Loading…")}
          </p>
        }
      >
        <MicrosoftSetup
          clientId={microsoftId}
          choice={tenantChoice}
          tenantId={tenantId}
          name={name}
          busy={busy}
          onClientId={setMicrosoftId}
          onChoice={setTenantChoice}
          onTenantId={setTenantId}
          onName={setName}
        />
      </Suspense>
    );
    actions = (
      <>
        {cancel}
        {back}
        <Button
          variant="primary"
          type="submit"
          form={form}
          disabled={busy || !microsoftId.trim() || (tenantChoice === "one" && !tenantId.trim())}
        >
          {t("Sign in with Microsoft")}
        </Button>
      </>
    );
  } else if (step.at === "waiting" && step.via === "microsoft") {
    title = t("Waiting for your browser");
    description = t("Finish signing in on Microsoft's page, then come back here.");
    body = (
      <div className="calendar-account-waiting" role="status">
        <p>{t("Mosaic waits up to five minutes and connects the account as soon as Microsoft sends you back.")}</p>
        <p>
          {t(
            "If Microsoft says “Need admin approval”, your organisation's administrator has to approve the app first; Mosaic can't get past that page. Cancel ends the wait.",
          )}
        </p>
      </div>
    );
    actions = (
      // Keyed: unkeyed, React would reuse the previous step's first button, and `autoFocus`
      // wouldn't move the focus off the one that was pressed and is gone.
      <Button key="cancel-sign-in" variant="secondary" autoFocus onClick={() => void calendarSync.cancelSignIn()}>
        {t("Cancel sign-in")}
      </Button>
    );
  } else if (step.at === "waiting") {
    title = t("Waiting for your browser");
    description = t("Finish signing in on Google's page, then come back here.");
    body = (
      <div className="calendar-account-waiting" role="status">
        <p>{t("Mosaic waits up to five minutes and connects the account as soon as Google sends you back.")}</p>
        <p>
          {t(
            "If the page in your browser says that the app is blocked or not allowed (an administrator of a Google Workspace can do that), Google doesn't tell Mosaic. Press Cancel: the wait ends and nothing is connected.",
          )}
        </p>
      </div>
    );
    actions = (
      // Keyed: unkeyed, React would reuse the previous step's first button, and `autoFocus`
      // wouldn't move the focus off the one that was pressed and is gone.
      <Button key="cancel-sign-in" variant="secondary" autoFocus onClick={() => void calendarSync.cancelSignIn()}>
        {t("Cancel sign-in")}
      </Button>
    );
  } else {
    const { account, report, chosen } = step;
    title = t("Choose calendars to sync");
    description = t("{name} is connected. Nothing has been imported yet: this is what a first sync would bring in.", {
      name: account.name,
    });
    body = (
      <>
        {account.kind === "microsoft" && <p className="mds-hint">{t(OUTLOOK_READ_ONLY)}</p>}
        <ul className="calendar-account-preview" aria-label={t("Calendars of the account")}>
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
                    {calendar.server_read_only && (
                      <> {tc("after a calendar's name", "(read-only: this account can't change it)")}</>
                    )}
                  </span>
                </label>
                <p className="mds-hint">{changes ? additions(added.length) : t("Mosaic couldn't look into it yet.")}</p>
                {added.length > 0 && (
                  <ul className="calendar-account-preview-events">
                    {added.slice(0, 5).map((change, index) => (
                      <li key={`${change.title}:${change.event_time}:${index}`}>
                        {change.title || tc("an event without a title", "(no title)")}
                        <span className="mds-hint"> · {eventTime(change.event_time)}</span>
                      </li>
                    ))}
                    {added.length > 5 && (
                      <li className="mds-hint">{tn(added.length - 5, "and {count} more", "and {count} more")}</li>
                    )}
                  </ul>
                )}
              </li>
            );
          })}
        </ul>
      </>
    );
    actions = (
      <>
        <Button disabled={busy} onClick={onClose}>
          {t("Not now")}
        </Button>
        <Button variant="primary" type="submit" form={form} disabled={busy || !chosen.length}>
          {busy
            ? t("Syncing…")
            : chosen.length === 1
              ? t("Sync 1 calendar")
              : t("Sync {count} calendars", { count: chosen.length })}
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
