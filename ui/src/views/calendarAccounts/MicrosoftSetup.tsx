import { useId } from "react";
import { TextField } from "../../design-system/components";
import { type MessageKey, msg, t } from "../../i18n";
import type { TenantChoice } from "./words";

const CHOICES: { value: TenantChoice; label: MessageKey }[] = [
  { value: "common", label: msg("Work, school and personal accounts (common)") },
  { value: "organizations", label: msg("Work or school accounts (organizations)") },
  { value: "consumers", label: msg("Personal accounts (consumers)") },
  { value: "one", label: msg("One organisation") },
];

/** What the owner sets up in Microsoft Entra, once (docs/CONNECT_A_CALENDAR.md). */
const ENTRA_STEPS: MessageKey[] = [
  msg(
    "At entra.microsoft.com, open App registrations and choose New registration. As supported account types, choose accounts in any organizational directory and personal Microsoft accounts; or, for your organisation only, accounts in this organizational directory only, and choose “One organisation” below.",
  ),
  msg(
    "Under Authentication, add the platform “Mobile and desktop applications” with the custom redirect URI http://127.0.0.1. If a sign-in later says that a client secret is needed, turn on “Allow public client flows”. Make no client secret.",
  ),
  msg(
    "Under API permissions, add Microsoft Graph's delegated permissions Calendars.ReadWrite, User.Read and offline_access. At work, if you can't agree to them yourself, an administrator grants admin consent there.",
  ),
  msg(
    "Copy the Application (client) ID from the registration's Overview into the field below, and for one organisation the Directory (tenant) ID too.",
  ),
];

/**
 * The owner's Microsoft app registration, for an Outlook sign-in: the Entra steps, its
 * Application (client) ID and which accounts it signs in. There is no address field (Microsoft
 * names the account) and no secret field (the registration has none). Loaded on demand.
 */
export default function MicrosoftSetup({
  clientId,
  choice,
  tenantId,
  name,
  busy,
  onClientId,
  onChoice,
  onTenantId,
  onName,
}: {
  clientId: string;
  choice: TenantChoice;
  tenantId: string;
  name: string;
  busy: boolean;
  onClientId(value: string): void;
  onChoice(value: TenantChoice): void;
  onTenantId(value: string): void;
  onName(value: string): void;
}) {
  const group = useId();
  return (
    <>
      <ol className="calendar-account-steps">
        {ENTRA_STEPS.map((text) => (
          <li key={text}>{t(text)}</li>
        ))}
      </ol>
      <p className="mds-hint">
        {t("These steps were written without access to Microsoft Entra and may not match it word for word.")}
      </p>
      <TextField
        label={t("Application (client) ID")}
        value={clientId}
        autoComplete="off"
        spellCheck={false}
        autoFocus
        required
        disabled={busy}
        onChange={(event) => onClientId(event.target.value)}
      />
      <fieldset className="calendar-account-choice" disabled={busy}>
        <legend>{t("Accounts this registration accepts")}</legend>
        {CHOICES.map((item) => (
          <label key={item.value}>
            <input type="radio" name={group} checked={choice === item.value} onChange={() => onChoice(item.value)} />{" "}
            {t(item.label)}
          </label>
        ))}
      </fieldset>
      {choice === "one" && (
        <TextField
          label={t("Directory (tenant) ID")}
          value={tenantId}
          hint={t("From the registration's Overview: the tenant ID, or a domain of your organisation.")}
          autoComplete="off"
          spellCheck={false}
          required
          disabled={busy}
          onChange={(event) => onTenantId(event.target.value)}
        />
      )}
      <TextField
        label={t("Name in Mosaic (optional)")}
        value={name}
        disabled={busy}
        onChange={(event) => onName(event.target.value)}
      />
    </>
  );
}
