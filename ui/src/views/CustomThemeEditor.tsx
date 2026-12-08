import { useId, useState } from "react";
import { AlertTriangle, ClipboardCopy, Copy, Trash2, Wand2 } from "lucide-react";
import { Button, TextField } from "../design-system/components";
import { normalizeHex } from "../colorMath";
import {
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

export const COLOR_LABELS: Record<keyof ThemeColors, { label: string; hint: string }> = {
  bg: { label: "Page", hint: "Background of notes and dialogs" },
  side: { label: "Sidebar", hint: "Navigation and panels" },
  text: { label: "Text", hint: "Body text and headings" },
  muted: { label: "Secondary text", hint: "Hints, labels and metadata" },
  faint: { label: "Faint text", hint: "Placeholders and disabled items" },
  border: { label: "Borders", hint: "Dividers and outlines" },
  accent: { label: "Accent", hint: "Links, buttons and selection" },
};

export const MODE_LABELS = { light: "Light", dark: "Dark" } as const;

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
        aria-label={`${label} color picker`}
        value={value}
        onChange={(event) => {
          setDraft(null);
          onChange(event.target.value);
        }}
      />
      <input
        id={id}
        className="mds-input"
        aria-label={`${label} hex value`}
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
      ? `Text, secondary text and accent are readable in ${modes.length === 2 ? "both modes" : `${MODE_LABELS[modes[0]].toLowerCase()} mode`}.`
      : `${issues.length} color ${issues.length === 1 ? "pair is" : "pairs are"} hard to read.`;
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
              {MODE_LABELS[issue.mode]}: {COLOR_LABELS[issue.color].label} on {COLOR_LABELS[issue.on].label} is{" "}
              {issue.ratio.toFixed(1)}:1, aim for at least {issue.minimum}:1.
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
      <h4 id={headingId}>Edit “{theme.name}”</h4>
      <TextField
        label="Theme name"
        value={theme.name}
        maxLength={CUSTOM_THEME_NAME_MAX}
        onChange={(event) => updateCustomTheme(theme.id, { name: event.target.value })}
        onBlur={(event) => {
          if (!event.target.value.trim()) updateCustomTheme(theme.id, { name: "My theme" });
        }}
      />
      <div className="custom-theme-grid" role="group" aria-label="Theme colors">
        <span />
        {(["light", "dark"] as const).map((mode) => (
          <strong key={mode} className="custom-theme-mode">
            {MODE_LABELS[mode]}
          </strong>
        ))}
        {THEME_COLOR_KEYS.map((key) => (
          <div key={key} className="custom-theme-row">
            <span className="custom-theme-label">
              {COLOR_LABELS[key].label}
              <small>{COLOR_LABELS[key].hint}</small>
            </span>
            {(["light", "dark"] as const).map((mode) => (
              <ColorField
                key={mode}
                label={`${MODE_LABELS[mode]} ${COLOR_LABELS[key].label}`}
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
          <Wand2 aria-hidden="true" /> Suggest dark from light
        </Button>
        <Button
          variant="secondary"
          onClick={() => updateCustomTheme(theme.id, { light: deriveCounterpart(theme.dark, "light") })}
        >
          <Wand2 aria-hidden="true" /> Suggest light from dark
        </Button>
      </div>
      <ContrastWarnings theme={theme} />
      <div className="custom-theme-actions">
        <Button
          variant="secondary"
          onClick={() =>
            void navigator.clipboard
              .writeText(themeCode(theme))
              .then(() => setCopied("Theme code copied. Paste it into the theme builder's Import a theme."))
              .catch(() => setCopied("Couldn't copy to the clipboard."))
          }
        >
          <ClipboardCopy aria-hidden="true" /> Copy theme code
        </Button>
        <Button variant="secondary" disabled={!canDuplicate} onClick={() => duplicateTheme(theme.id)}>
          <Copy aria-hidden="true" /> Duplicate
        </Button>
        <Button
          variant="danger"
          onClick={(event) => {
            const opener = event.currentTarget;
            void useUi
              .getState()
              .ask({
                title: `Delete “${theme.name}”?`,
                body: "This custom theme is removed from this Mac. If it is in use, Mosaic switches to Classic.",
                confirmLabel: "Delete theme",
                danger: true,
              })
              .then((ok) => {
                if (ok) deleteCustomTheme(theme.id);
                else if (opener.isConnected) opener.focus({ preventScroll: true });
              });
          }}
        >
          <Trash2 aria-hidden="true" /> Delete…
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
