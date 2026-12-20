import { Fragment, useId, useRef, useState } from "react";
import { RotateCcw } from "lucide-react";
import { Button, IconButton, Notice, SettingRow, SettingsGroup, Switch } from "../design-system/components";
import { DEFAULT_PREFS, useSettings } from "../state/settings";
import { DEFAULT_VAULT_PREFS, saveVaultPreferences, useVaultPreferences } from "../state/vaultPreferences";
import { useUi } from "../state/ui";
import { errorMessage } from "../ipc/types";
import { spellcheckLanguageName, useSpellcheckLanguages } from "../spellcheckLanguage";
import { DesignSystemScope } from "./DesignSystemScope";
import "./editorFilesSettings.css";
import { msg, t } from "../i18n";

const EDITOR_PREFERENCES = [
  { name: "spellcheck", label: msg("Spellcheck"), hint: msg("Underline misspelled words in notes.") },
  {
    name: "sourceLineNumbers",
    label: msg("Source line numbers"),
    hint: msg("Applies to source/code editors, not Markdown live preview."),
  },
  {
    name: "confirmTrash",
    label: msg("Ask before moving to the Trash"),
    hint: msg("Files always go to the macOS Trash, so they can be restored either way."),
  },
  {
    name: "canvasMinimap",
    label: msg("Canvas minimap"),
    hint: msg("Show a small map of the whole canvas in its corner."),
  },
  {
    name: "canvasSnapToGrid",
    label: msg("Snap canvas cards to the grid"),
    hint: msg("Cards line up on the canvas dots when you move or resize them."),
  },
] as const;

function EditorPreference({ name, ...words }: (typeof EDITOR_PREFERENCES)[number]) {
  const label = t(words.label),
    hint = t(words.hint);
  const checked = useSettings((s) => s[name]);
  const id = useId();
  return (
    <SettingRow label={label} hint={hint} controlId={id} hintId={`${id}-hint`}>
      <Switch
        id={id}
        label={label}
        aria-describedby={`${id}-hint`}
        checked={checked}
        onCheckedChange={(value) => useSettings.getState().set(name, value)}
      />
      <IconButton
        label={t("Reset {label}", { label })}
        onClick={() => useSettings.getState().set(name, DEFAULT_PREFS[name])}
      >
        <RotateCcw aria-hidden="true" />
      </IconButton>
    </SettingRow>
  );
}

/** Which language spelling is checked in; Automatic lets macOS detect it from the text. */
function SpellcheckLanguagePreference() {
  const spellcheck = useSettings((s) => s.spellcheck);
  const code = useSettings((s) => s.spellcheckLanguage);
  const { languages, notice } = useSpellcheckLanguages();
  const listed = languages ?? [];
  const id = useId();
  const choose = (value: string) => {
    useSpellcheckLanguages.setState({ notice: null });
    useSettings.getState().set("spellcheckLanguage", value);
  };
  return (
    <>
      <SettingRow
        label={t("Spelling language")}
        hint={t("Automatic checks each text in the language macOS detects. Choose one if it guesses wrong.")}
        controlId={id}
        hintId={`${id}-hint`}
      >
        <select
          id={id}
          className="mds-input editor-spellcheck-language"
          aria-describedby={`${id}-hint${notice ? ` ${id}-notice` : ""}`}
          value={listed.includes(code) ? code : ""}
          disabled={!spellcheck}
          onChange={(event) => choose(event.target.value)}
        >
          <option value="">{t("Automatic")}</option>
          {listed.map((language) => (
            <option key={language} value={language}>
              {spellcheckLanguageName(language)}
            </option>
          ))}
        </select>
        <IconButton label={t("Reset spellcheck language")} disabled={!spellcheck} onClick={() => choose("")}>
          <RotateCcw aria-hidden="true" />
        </IconButton>
      </SettingRow>
      {notice && (
        <div id={`${id}-notice`}>
          <Notice tone="warning">{notice}</Notice>
        </div>
      )}
    </>
  );
}

function HtmlPreviewPreference() {
  const { root, value, error: loadError } = useVaultPreferences();
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const id = useId();
  const problem = error ?? loadError;
  const disabled = busy || !root || !!loadError;
  const update = async (name: "allow_html_scripts" | "allow_html_internet", checked: boolean) => {
    if (disabled || pending.current) return;
    pending.current = true;
    setBusy(true);
    setError(null);
    try {
      await saveVaultPreferences({ [name]: checked });
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };
  return (
    <>
      {(
        [
          {
            name: "allow_html_scripts",
            label: t("Allow scripts in HTML previews"),
            hint: t(
              "Run scripts by default for HTML files in this vault. Internet access has its own setting below. Each preview can override scripts for the current session.",
            ),
          },
          {
            name: "allow_html_internet",
            label: t("Allow internet in HTML previews"),
            hint: t(
              "Load each HTML page’s listed external sites without asking. Each preview can block internet access for the current session. Scripts have their own setting above.",
            ),
          },
        ] as const
      ).map(({ name, label, hint }) => (
        <SettingRow key={name} label={label} hint={hint} controlId={`${id}-${name}`} hintId={`${id}-${name}-hint`}>
          <Switch
            id={`${id}-${name}`}
            label={label}
            aria-describedby={`${id}-${name}-hint${problem ? ` ${id}-error` : ""}`}
            checked={value[name]}
            disabled={disabled}
            onCheckedChange={(checked) => void update(name, checked)}
          />
          <IconButton
            label={t("Reset {label}", { label })}
            disabled={disabled}
            onClick={() => void update(name, DEFAULT_VAULT_PREFS[name])}
          >
            <RotateCcw aria-hidden="true" />
          </IconButton>
        </SettingRow>
      ))}
      {busy && (
        <p className="mds-hint editor-settings-note" role="status">
          {t("Saving HTML preview policy…")}
        </p>
      )}
      {problem && (
        <div id={`${id}-error`}>
          <Notice tone="error">{problem}</Notice>
        </div>
      )}
    </>
  );
}

export function EditorFilesSettings() {
  const root = useVaultPreferences((s) => s.root);
  return (
    <DesignSystemScope className="editor-files-settings" role="group" aria-label={t("Editor & files preferences")}>
      <SettingsGroup title={t("Editing & files")} description={t("App-wide · Writing aids and file safety")}>
        {EDITOR_PREFERENCES.map((preference) => (
          <Fragment key={preference.name}>
            <EditorPreference {...preference} />
            {preference.name === "spellcheck" && <SpellcheckLanguagePreference />}
          </Fragment>
        ))}
      </SettingsGroup>
      <SettingsGroup
        title={t("HTML previews")}
        description={t("These defaults belong to the open vault. Both are off by default.")}
      >
        <HtmlPreviewPreference key={root} />
      </SettingsGroup>
      <p className="mds-hint editor-settings-note">
        {t(
          "Daily notes, new note destinations and attachments are configured per vault in Vault folders. Connections and agent safety are in the AI workspace.",
        )}
      </p>
      <Button
        variant="secondary"
        className="editor-section-reset"
        onClick={(event) => {
          const opener = event.currentTarget;
          void useUi
            .getState()
            .ask({
              title: t("Reset Editor?"),
              body: t(
                "Only this app-wide section returns to its defaults. Vault files, templates, permissions and history are unchanged.",
              ),
              confirmLabel: t("Reset section"),
            })
            .then((accepted) => {
              if (accepted) {
                for (const { name } of EDITOR_PREFERENCES) useSettings.getState().set(name, DEFAULT_PREFS[name]);
                useSettings.getState().set("spellcheckLanguage", DEFAULT_PREFS.spellcheckLanguage);
              }
              if (opener.isConnected) opener.focus({ preventScroll: true });
            });
        }}
      >
        {t("Reset Editor…")}
      </Button>
    </DesignSystemScope>
  );
}
