import { useId, useRef, useState } from "react";
import { Button, Dialog, Notice, SettingRow, SettingsGroup, Switch, TextField } from "../design-system/components";
import { api } from "../ipc/api";
import { errorMessage, type BackupCreated } from "../ipc/types";
import "./backupSettings.css";
import { t, tn, tx } from "../i18n";

/** The shortest passphrase a new encrypted backup takes; the backend refuses a shorter one too. */
export const MIN_PASSPHRASE_CHARS = 12;
const ENCRYPTED_EXTENSION = "mosaic-backup.age";

/** A name for a new bundle: the vault, the day and the minute, so two backups rarely collide. */
function bundleName(vaultName: string, encrypted: boolean, now = new Date()) {
  const two = (n: number) => String(n).padStart(2, "0");
  const stamp = `${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())} ${two(now.getHours())}${two(now.getMinutes())}`;
  const name = `${vaultName.replace(/[/:\\]/g, "-")} backup ${stamp}`;
  return encrypted ? `${name}.${ENCRYPTED_EXTENSION}` : name;
}

/** Settings › Vault folders › Backup: a recovery bundle of this vault, kept somewhere else. */
export function BackupSettings({ vaultName, disabled }: { vaultName: string; disabled?: boolean }) {
  const [open, setOpen] = useState(false);
  const [made, setMade] = useState<BackupCreated | null>(null);
  const opener = useRef<HTMLButtonElement>(null);
  return (
    <SettingsGroup title={t("Backup")} description={t("This vault · A recovery copy to keep somewhere else")}>
      <SettingRow
        label={t("Back up this vault")}
        hint={t(
          "Saves the notes, attachments and planner outside the vault, optionally encrypted with a passphrase. Restoring makes a new vault: run “mosaic backup restore” in a terminal.",
        )}
      >
        <Button ref={opener} variant="secondary" disabled={disabled} onClick={() => setOpen(true)}>
          {t("Back up…")}
        </Button>
      </SettingRow>
      {made && (
        <Notice>
          <strong>{made.encrypted ? t("Encrypted backup saved.") : t("Backup saved.")}</strong>{" "}
          {tx(
            "{files} in <span>{path}</span>.",
            { span: (text) => <span className="backup-path">{text}</span> },
            { files: tn(made.files, "1 file", "{count} files"), path: made.path },
          )}{" "}
          {made.encrypted
            ? t("Keep the passphrase: without it nobody can open this backup.")
            : t("It is not encrypted: protect it like the notes themselves.")}
        </Notice>
      )}
      {open && (
        <BackupDialog
          vaultName={vaultName}
          returnFocusRef={opener}
          onClose={() => setOpen(false)}
          onMade={(result) => {
            setMade(result);
            setOpen(false);
          }}
        />
      )}
    </SettingsGroup>
  );
}

/**
 * Asks what the backup holds and whether to encrypt it, then has the host ask where to save it. A passphrase lives in
 * this dialog's two fields only: it is handed to the backend once and the fields are emptied before
 * that call is awaited, so nothing of it stays in the page whether the backup succeeds or fails.
 */
export function BackupDialog({
  vaultName,
  onClose,
  onMade,
  returnFocusRef,
}: {
  vaultName: string;
  onClose(): void;
  onMade(result: BackupCreated): void;
  returnFocusRef?: React.RefObject<HTMLElement | null>;
}) {
  const [includePrivate, setIncludePrivate] = useState(false);
  const [encrypt, setEncrypt] = useState(false);
  const [passphrase, setPassphrase] = useState("");
  const [repeat, setRepeat] = useState("");
  const [shown, setShown] = useState(false);
  const [checked, setChecked] = useState(false);
  const [busy, setBusy] = useState(false);
  // What is happening while the dialog can't be used, said in a live region: the button's own
  // label changing is not announced.
  const [progress, setProgress] = useState("");
  const [error, setError] = useState("");
  const privateId = useId();
  const encryptId = useId();
  const formId = useId();
  const passphraseInput = useRef<HTMLInputElement>(null);

  const tooShort = [...passphrase].length < MIN_PASSPHRASE_CHARS;
  const differs = passphrase !== repeat;
  const forget = () => {
    setPassphrase("");
    setRepeat("");
    setShown(false);
    setChecked(false);
  };
  const submit = async () => {
    if (busy) return;
    setError("");
    if (encrypt && (tooShort || differs)) {
      setChecked(true);
      passphraseInput.current?.focus();
      return;
    }
    setBusy(true);
    setProgress(t("Choose where to save the backup."));
    try {
      // The host shows the save dialog and keeps the answer: this page gets a token for it, good for
      // one backup. Cancelling the dialog keeps what was typed.
      const destination = await api.chooseBackupDestination(bundleName(vaultName, encrypt), encrypt);
      if (!destination) return;
      const secret = encrypt ? passphrase : null;
      forget();
      setProgress(
        secret === null
          ? t("Backing up… Keep this window open until it is done.")
          : t("Encrypting and backing up… Keep this window open until it is done."),
      );
      onMade(await api.createBackup(destination.token, includePrivate, secret));
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setBusy(false);
      setProgress("");
    }
  };
  const close = () => {
    forget();
    onClose();
  };
  const fieldProps = {
    type: shown ? "text" : "password",
    // A new secret: no saved password is offered for it. A browser's password manager may still
    // offer to save what is typed (the browser preview); the app's own web view (WKWebView) has none.
    autoComplete: "new-password",
    autoCapitalize: "off",
    autoCorrect: "off",
    spellCheck: false,
    disabled: busy,
  } as const;
  return (
    <Dialog
      open
      title={t("Back up this vault")}
      description={t("Saves a copy of {vaultName} to a place you choose. Nothing in the vault changes.", { vaultName })}
      size="wide"
      dismissible={!busy}
      returnFocusRef={returnFocusRef}
      onClose={close}
      actions={
        <>
          <Button onClick={close} disabled={busy}>
            {t("Cancel")}
          </Button>
          <Button variant="primary" type="submit" form={formId} disabled={busy}>
            {busy ? t("Backing up…") : t("Choose where to save…")}
          </Button>
        </>
      }
    >
      <form
        id={formId}
        className="backup-form"
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <SettingRow
          label={t("Include private state")}
          hint={t(
            "Undo history and proposals, bookmarks, folder rules for AI, workflow runs and this vault's settings. Leave off for a copy of the notes and planner only.",
          )}
          controlId={privateId}
          hintId={`${privateId}-hint`}
        >
          <Switch
            id={privateId}
            label={t("Include private state")}
            aria-describedby={`${privateId}-hint`}
            checked={includePrivate}
            disabled={busy}
            onCheckedChange={setIncludePrivate}
          />
        </SettingRow>
        <SettingRow
          label={t("Encrypt with a passphrase")}
          hint={t(
            "One file that only the passphrase opens. Without encryption the backup is a folder that anyone who can reach it can read.",
          )}
          controlId={encryptId}
          hintId={`${encryptId}-hint`}
        >
          <Switch
            id={encryptId}
            label={t("Encrypt with a passphrase")}
            aria-describedby={`${encryptId}-hint`}
            checked={encrypt}
            disabled={busy}
            onCheckedChange={(on) => {
              setEncrypt(on);
              if (!on) forget();
            }}
          />
        </SettingRow>
        {encrypt && (
          <div className="backup-passphrase">
            <Notice tone="warning">
              {tx(
                "<strong>There is no way to recover this backup if you lose the passphrase.</strong> Mosaic doesn’t keep it and can’t reset it. Store it somewhere safe, such as a password manager.",
                { strong: (text) => <strong>{text}</strong> },
              )}
            </Notice>
            <TextField
              {...fieldProps}
              ref={passphraseInput}
              label={t("Passphrase")}
              value={passphrase}
              hint={t(
                "At least {MIN_PASSPHRASE_CHARS} characters. Length is what counts: a few unrelated words work well.",
                { MIN_PASSPHRASE_CHARS },
              )}
              error={
                checked && tooShort
                  ? t("Use at least {MIN_PASSPHRASE_CHARS} characters for the passphrase.", { MIN_PASSPHRASE_CHARS })
                  : undefined
              }
              onChange={(event) => setPassphrase(event.target.value)}
            />
            <TextField
              {...fieldProps}
              label={t("Repeat passphrase")}
              value={repeat}
              error={checked && !tooShort && differs ? t("The two passphrases differ.") : undefined}
              onChange={(event) => setRepeat(event.target.value)}
            />
            <Button
              className="backup-show"
              aria-pressed={shown}
              disabled={busy}
              onClick={() => setShown((value) => !value)}
            >
              {shown ? t("Hide passphrase") : t("Show passphrase")}
            </Button>
          </div>
        )}
        {/* Always there, so that what appears in it is announced. */}
        <p className="backup-progress" role="status">
          {progress}
        </p>
        {error && <Notice tone="error">{error}</Notice>}
      </form>
    </Dialog>
  );
}
