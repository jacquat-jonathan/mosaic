import { useId, useRef, useState } from "react";
import { RotateCcw } from "lucide-react";
import { Button, IconButton, Notice, SettingRow, SettingsGroup } from "../design-system/components";
import { errorMessage } from "../ipc/types";
import { useVault } from "../state/vault";
import {
  DEFAULT_VAULT_PREFS,
  loadVaultPreferences,
  saveVaultPreferences,
  useVaultPreferences,
} from "../state/vaultPreferences";
import { DesignSystemScope } from "./DesignSystemScope";
import { AppPreference, SectionReset } from "./PreferenceControls";
import "./preferenceSettings.css";
import { msg, t } from "../i18n";

const VAULT_CHOICES = [
  {
    name: "link_style",
    label: msg("New link syntax"),
    hint: msg("Only new Mosaic-generated links change. Both styles remain readable."),
    options: [
      ["wiki", msg("Wiki [[title]]")],
      ["markdown", msg("Markdown [title](path)")],
    ],
  },
] as const;

function VaultChoices({ root }: { root: string | null }) {
  const { value, error: loadError } = useVaultPreferences();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pending = useRef(false);
  const id = useId();
  const problem = error ?? loadError;
  const current = () =>
    !!root && useVault.getState().vault?.root === root && useVaultPreferences.getState().root === root;
  const disabled = busy || !current() || !!loadError;
  const update = async (name: "link_style", next: string) => {
    if (pending.current || !current() || useVaultPreferences.getState().error) return;
    pending.current = true;
    setBusy(true);
    setError(null);
    try {
      await saveVaultPreferences({ [name]: next as "wiki" | "markdown" });
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };
  return (
    <>
      {VAULT_CHOICES.map(({ name, label, hint, options }) => (
        <div key={name}>
          <SettingRow label={t(label)} hint={t(hint)} controlId={`${id}-${name}`} hintId={`${id}-${name}-hint`}>
            <select
              id={`${id}-${name}`}
              className="mds-input"
              value={value[name]}
              disabled={disabled}
              aria-describedby={`${id}-${name}-hint${problem ? ` ${id}-error` : ""}`}
              onChange={(event) => void update(name, event.target.value)}
            >
              {options.map(([value, label]) => (
                <option key={value} value={value}>
                  {t(label)}
                </option>
              ))}
            </select>
            <IconButton
              label={t("Reset {label}", { label: t(label) })}
              disabled={disabled}
              onClick={() => void update(name, DEFAULT_VAULT_PREFS[name])}
            >
              <RotateCcw aria-hidden="true" />
            </IconButton>
          </SettingRow>
        </div>
      ))}
      {busy && (
        <p className="mds-hint preference-note" role="status">
          {t("Saving vault preferences…")}
        </p>
      )}
      {problem && (
        <div id={`${id}-error`}>
          <Notice tone="error">
            {problem}
            {loadError && root && (
              <>
                {" "}
                <Button variant="secondary" onClick={() => void loadVaultPreferences(root)}>
                  {t("Retry vault preferences")}
                </Button>
              </>
            )}
          </Notice>
        </div>
      )}
      {!root && <Notice>{t("Open a vault to configure link syntax.")}</Notice>}
    </>
  );
}

export function CalendarLinksSettings() {
  const root = useVault((state) => state.vault?.root ?? null);
  return (
    <DesignSystemScope className="preference-settings" role="group" aria-label={t("Calendar & note links preferences")}>
      <p className="mds-hint preference-note">
        {t("Week start and link opening apply app-wide. Generated link syntax belongs to the open vault.")}
      </p>
      <SettingsGroup title={t("Calendar")} description={t("App-wide")}>
        <AppPreference
          name="weekStart"
          label={t("Week starts on")}
          options={[
            ["monday", t("Monday")],
            ["sunday", t("Sunday")],
          ]}
        />
      </SettingsGroup>
      <SettingsGroup
        title={t("Note links")}
        description={t("Generated syntax is vault-specific; link opening is app-wide.")}
      >
        <VaultChoices key={root} root={root} />
        <AppPreference
          name="openLinksNewTab"
          label={t("Open note links in a new tab")}
          hint={t(
            "Explicit new-tab modifiers and commands take precedence. External links still open in your browser.",
          )}
        />
      </SettingsGroup>
      <SectionReset keys={["weekStart", "openLinksNewTab"]} label={t("Calendar app preferences")} />
    </DesignSystemScope>
  );
}
