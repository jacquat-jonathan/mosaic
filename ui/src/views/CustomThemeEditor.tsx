import { useId, useState } from "react";
import { AlertTriangle, ClipboardCopy, Copy, Trash2, Wand2 } from "lucide-react";
import { Button, TextField } from "../design-system/components";
import { normalizeHex } from "../colorMath";
import {
  type ContrastIssue,
  contrastIssues,
  type CustomTheme,
  CUSTOM_THEME_NAME_MAX,
  MAX_CUSTOM_THEMES,
  deriveCounterpart,
  THEME_COLOR_KEYS,
  type ThemeColors,
  themeCode,
} from "../colorThemes";
import { deleteCustomTheme, duplicateTheme, setCustomThemeColor, updateCustomTheme } from "../state/customThemes";
import { useSettings } from "../state/settings";
import { useUi } from "../state/ui";
import { msg, msgc, t, tn, type MessageKey } from "../i18n";

export const COLOR_LABELS: Record<keyof ThemeColors, { label: MessageKey; hint: MessageKey }> = {
  bg: { label: msgc("theme color", "Page"), hint: msg("Background of notes and dialogs") },
  side: { label: msg("Sidebar"), hint: msg("Navigation and panels") },
  text: { label: msg("Text"), hint: msg("Body text and headings") },
  muted: { label: msg("Secondary text"), hint: msg("Hints, labels and metadata") },
  faint: { label: msg("Faint text"), hint: msg("Placeholders and disabled items") },
  border: { label: msg("Borders"), hint: msg("Dividers and outlines") },
  accent: { label: msg("Accent"), hint: msg("Links, buttons and selection") },
};

export const MODE_LABELS = { light: msg("Light"), dark: msg("Dark") } as const;

/** The numbers of a contrast problem, for its sentence. */
const contrastValues = (issue: ContrastIssue) => ({
  color: t(COLOR_LABELS[issue.color].label),
  background: t(COLOR_LABELS[issue.on].label),
  ratio: issue.ratio.toFixed(1),
  minimum: issue.minimum,
});

/** "Light Page", "Dark Accent": a colour field's name. */
/** Each colour field's label, whole per mode, so a translation can order and agree the words. */
const FIELD_LABELS: Record<"light" | "dark", Record<keyof ThemeColors, MessageKey>> = {
  light: {
    bg: msg("Light Page"),
    side: msg("Light Sidebar"),
    text: msg("Light Text"),
    muted: msg("Light Secondary text"),
    faint: msg("Light Faint text"),
    border: msg("Light Borders"),
    accent: msg("Light Accent"),
  },
  dark: {
    bg: msg("Dark Page"),
    side: msg("Dark Sidebar"),
    text: msg("Dark Text"),
    muted: msg("Dark Secondary text"),
    faint: msg("Dark Faint text"),
    border: msg("Dark Borders"),
    accent: msg("Dark Accent"),
  },
};

export const colorFieldLabel = (mode: "light" | "dark", key: keyof ThemeColors) => t(FIELD_LABELS[mode][key]);

/** One colour: a native picker plus a hex field that accepts #abc and #aabbcc. */
export function ColorField({
  label,
  value,
  onChange,
}: {
  label: string;
  value: string;
  onChange(value: string): void;
}) {
  const id = useId();
  const [draft, setDraft] = useState<string | null>(null);
  const invalid = draft !== null && normalizeHex(draft) === null;
  return (
    <div className="custom-color-field">
      <input
        type="color"
        aria-label={t("{label} color picker", { label })}
        value={value}
        onChange={(event) => {
          setDraft(null);
          onChange(event.target.value);
        }}
      />
      <input
        id={id}
        className="mds-input"
        aria-label={t("{label} hex value", { label })}
        aria-invalid={invalid || undefined}
        spellCheck={false}
        maxLength={7}
        value={draft ?? value}
        onChange={(event) => {
          setDraft(event.target.value);
          const hex = normalizeHex(event.target.value);
          if (hex) onChange(hex);
        }}
        onBlur={() => setDraft(null)}
      />
    </div>
  );
}

export function ContrastWarnings({
  theme,
  modes = ["light", "dark"],
}: {
  theme: Pick<CustomTheme, "light" | "dark">;
  modes?: readonly ("light" | "dark")[];
}) {
  const issues = contrastIssues(theme).filter((issue) => modes.includes(issue.mode));
  const summary =
    issues.length === 0
      ? modes.length === 2
        ? t("Text, secondary text and accent are readable in both modes.")
        : modes[0] === "light"
          ? t("Text, secondary text and accent are readable in light mode.")
          : t("Text, secondary text and accent are readable in dark mode.")
      : tn(issues.length, "{count} color pair is hard to read.", "{count} color pairs are hard to read.");
  return (
    <div className="custom-theme-contrast" data-ok={issues.length === 0}>
      {/* One short, always-mounted live region; the detailed list is not re-announced on every change. */}
      <p className="custom-theme-summary" role="status">
        {issues.length > 0 && <AlertTriangle aria-hidden="true" />}
        {summary}
      </p>
      {issues.length > 0 && (
        <ul>
          {issues.map((issue) => (
            <li key={`${issue.mode}-${issue.color}-${issue.on}`}>
              {issue.mode === "light"
                ? t("Light: {color} on {background} is {ratio}:1, aim for at least {minimum}:1.", contrastValues(issue))
                : t("Dark: {color} on {background} is {ratio}:1, aim for at least {minimum}:1.", contrastValues(issue))}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** Edits the selected custom theme in place; every change applies right away. */
export function CustomThemeEditor({ theme }: { theme: CustomTheme }) {
  const headingId = useId();
  const canDuplicate = useSettings((state) => state.customThemes.length < MAX_CUSTOM_THEMES);
  const [copied, setCopied] = useState<string | null>(null);
  return (
    <section className="custom-theme-editor" aria-labelledby={headingId}>
      <h4 id={headingId}>{t("Edit “{name}”", { name: theme.name })}</h4>
      <TextField
        label={t("Theme name")}
        value={theme.name}
        maxLength={CUSTOM_THEME_NAME_MAX}
        onChange={(event) => updateCustomTheme(theme.id, { name: event.target.value })}
        onBlur={(event) => {
          if (!event.target.value.trim()) updateCustomTheme(theme.id, { name: t("My theme") });
        }}
      />
      <div className="custom-theme-grid" role="group" aria-label={t("Theme colors")}>
        <span />
        {(["light", "dark"] as const).map((mode) => (
          <strong key={mode} className="custom-theme-mode">
            {t(MODE_LABELS[mode])}
          </strong>
        ))}
        {THEME_COLOR_KEYS.map((key) => (
          <div key={key} className="custom-theme-row">
            <span className="custom-theme-label">
              {t(COLOR_LABELS[key].label)}
              <small>{t(COLOR_LABELS[key].hint)}</small>
            </span>
            {(["light", "dark"] as const).map((mode) => (
              <ColorField
                key={mode}
                label={colorFieldLabel(mode, key)}
                value={theme[mode][key]}
                onChange={(value) => setCustomThemeColor(theme.id, mode, key, value)}
              />
            ))}
          </div>
        ))}
      </div>
      <div className="custom-theme-actions">
        <Button
          variant="secondary"
          onClick={() => updateCustomTheme(theme.id, { dark: deriveCounterpart(theme.light, "dark") })}
        >
          <Wand2 aria-hidden="true" /> {t("Suggest dark from light")}
        </Button>
        <Button
          variant="secondary"
          onClick={() => updateCustomTheme(theme.id, { light: deriveCounterpart(theme.dark, "light") })}
        >
          <Wand2 aria-hidden="true" /> {t("Suggest light from dark")}
        </Button>
      </div>
      <ContrastWarnings theme={theme} />
      <div className="custom-theme-actions">
        <Button
          variant="secondary"
          onClick={() =>
            void navigator.clipboard
              .writeText(themeCode(theme))
              .then(() => setCopied(t("Theme code copied. Paste it into the theme builder's Import a theme.")))
              .catch(() => setCopied(t("Couldn't copy to the clipboard.")))
          }
        >
          <ClipboardCopy aria-hidden="true" /> {t("Copy theme code")}
        </Button>
        <Button variant="secondary" disabled={!canDuplicate} onClick={() => duplicateTheme(theme.id)}>
          <Copy aria-hidden="true" /> {t("Duplicate")}
        </Button>
        <Button
          variant="danger"
          onClick={(event) => {
            const opener = event.currentTarget;
            void useUi
              .getState()
              .ask({
                title: t("Delete “{name}”?", { name: theme.name }),
                body: t("This custom theme is removed from this Mac. If it is in use, Mosaic switches to Classic."),
                confirmLabel: t("Delete theme"),
                danger: true,
              })
              .then((ok) => {
                if (ok) deleteCustomTheme(theme.id);
                else if (opener.isConnected) opener.focus({ preventScroll: true });
              });
          }}
        >
          <Trash2 aria-hidden="true" /> {t("Delete…")}
        </Button>
      </div>
      {copied && (
        <p className="mds-hint" role="status">
          {copied}
        </p>
      )}
    </section>
  );
}
