import { type CSSProperties, useEffect, useId, useRef, useState } from "react";
import { ArrowLeft, ArrowRight, Check, ClipboardCopy, Upload, Wand2 } from "lucide-react";
import { Button, TextArea, TextField } from "../design-system/components";
import {
  COLOR_THEMES,
  type CustomTheme,
  CUSTOM_THEME_NAME_MAX,
  deriveCounterpart,
  findPalette,
  MAX_CUSTOM_THEMES,
  paletteFromColor,
  parseThemeCode,
  THEME_COLOR_KEYS,
  type ThemeColors,
  themeCode,
} from "../colorThemes";
import { addCustomTheme } from "../state/customThemes";
import { useSettings } from "../state/settings";
import { COLOR_LABELS, ColorField, ContrastWarnings, MODE_LABELS } from "./CustomThemeEditor";
import "./themeBuilder.css";

type Draft = Pick<CustomTheme, "name" | "light" | "dark">;
type Start = "color" | "palette" | "import";
type Mode = "light" | "dark";

const STEPS = ["Start", "Light mode", "Dark mode", "Review"] as const;

/** A small mock of the app drawn with a draft's colours, so a scheme can be judged before saving. */
export function ThemePreview({ colors, mode }: { colors: ThemeColors; mode: Mode }) {
  const style = {
    "--p-bg": colors.bg,
    "--p-side": colors.side,
    "--p-text": colors.text,
    "--p-muted": colors.muted,
    "--p-faint": colors.faint,
    "--p-border": colors.border,
    "--p-accent": colors.accent,
    "--p-on-accent": mode === "dark" ? colors.bg : "#ffffff",
  } as CSSProperties;
  return (
    <figure className="theme-preview" style={style} aria-label={`${MODE_LABELS[mode]} mode preview`}>
      <div className="theme-preview-side" aria-hidden="true">
        <span className="theme-preview-item" data-active="true">
          Welcome
        </span>
        <span className="theme-preview-item">Projects</span>
        <span className="theme-preview-item">Daily</span>
        <span className="theme-preview-faint">3 more…</span>
      </div>
      <div className="theme-preview-page" aria-hidden="true">
        <strong>Meeting notes</strong>
        <p>
          Capture ideas, connect your <u>project notes</u>, and decide what comes next.
        </p>
        <small>Edited 2 minutes ago</small>
        <span className="theme-preview-button">Share</span>
      </div>
      <figcaption>{MODE_LABELS[mode]}</figcaption>
    </figure>
  );
}

function ColorsStep({
  mode,
  colors,
  onChange,
}: {
  mode: Mode;
  colors: ThemeColors;
  onChange(key: keyof ThemeColors, value: string): void;
}) {
  return (
    <div className="theme-builder-split">
      <div className="theme-builder-fields" role="group" aria-label={`${MODE_LABELS[mode]} colors`}>
        {THEME_COLOR_KEYS.map((key) => (
          <div key={key} className="theme-builder-field">
            <span className="custom-theme-label">
              {COLOR_LABELS[key].label}
              <small>{COLOR_LABELS[key].hint}</small>
            </span>
            <ColorField
              label={`${MODE_LABELS[mode]} ${COLOR_LABELS[key].label}`}
              value={colors[key]}
              onChange={(value) => onChange(key, value)}
            />
          </div>
        ))}
      </div>
      <ThemePreview colors={colors} mode={mode} />
    </div>
  );
}

/** A step-by-step page for making a custom theme: start point, light colours, dark colours, review. */
export function ThemeBuilder({ onClose }: { onClose(): void }) {
  const customThemes = useSettings((state) => state.customThemes);
  const selected = useSettings((state) => state.colorTheme);
  const headingId = useId();
  const fileInput = useRef<HTMLInputElement>(null);
  const [step, setStep] = useState(0);
  const [start, setStart] = useState<Start>("color");
  const [seed, setSeed] = useState(() => findPalette(selected, customThemes).light.accent);
  const [source, setSource] = useState<string>(selected);
  const [code, setCode] = useState("");
  const [importError, setImportError] = useState<string | null>(null);
  const [draft, setDraft] = useState<Draft>(() => ({ name: "My theme", ...paletteFromColor(seed) }));
  const [darkEdited, setDarkEdited] = useState(false);
  const [copied, setCopied] = useState<string | null>(null);
  const [imported, setImported] = useState<string | null>(null);
  const stepHeading = useRef<HTMLHeadingElement>(null);
  // Opening the builder and every step change swap the page: move focus to the new step's heading.
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs once per step
  useEffect(() => stepHeading.current?.focus({ preventScroll: false }), [step]);
  const full = customThemes.length >= MAX_CUSTOM_THEMES;

  const startFrom = (next: Omit<Draft, "name">, edited = false) => {
    setImported(null); // the draft no longer holds the imported theme
    setDraft((current) => ({ ...current, ...next }));
    setDarkEdited(edited);
  };
  const importCode = (text: string) => {
    const theme = parseThemeCode(text);
    if (!theme) {
      setImportError("That isn't a Mosaic theme. Paste the code from Copy theme code, or choose its .json file.");
      return false;
    }
    setImportError(null);
    setImported(text);
    setDraft(theme);
    setDarkEdited(true);
    return true;
  };
  const setColor = (mode: Mode, key: keyof ThemeColors, value: string) => {
    if (mode === "dark") setDarkEdited(true);
    setDraft((current) => ({ ...current, [mode]: { ...current[mode], [key]: value } }));
  };
  const goTo = (next: number) => {
    // Import only new code, so going Back to Start and on again keeps the edits made since.
    if (step === 0 && next > 0 && start === "import" && code !== imported && !importCode(code)) return;
    // Entering dark mode for the first time: suggest it from the light colours.
    if (next === 2 && !darkEdited)
      setDraft((current) => ({ ...current, dark: deriveCounterpart(current.light, "dark") }));
    setStep(next);
  };
  const copy = (text: string) =>
    void navigator.clipboard
      .writeText(text)
      .then(() => setCopied("Theme code copied. Share it, or paste it into Import a theme."))
      .catch(() => setCopied("Couldn't copy to the clipboard."));

  return (
    <section className="theme-builder" aria-labelledby={headingId}>
      <header className="theme-builder-head">
        <Button variant="quiet" onClick={onClose}>
          <ArrowLeft aria-hidden="true" /> Appearance
        </Button>
        <h3 id={headingId}>Theme builder</h3>
      </header>
      <ol className="theme-builder-steps" aria-label="Steps">
        {STEPS.map((label, index) => (
          <li key={label} aria-current={index === step ? "step" : undefined} data-done={index < step || undefined}>
            <span aria-hidden="true">{index < step ? <Check /> : index + 1}</span>
            {label}
          </li>
        ))}
      </ol>

      <div className="theme-builder-body">
        {step === 0 && (
          <>
            <h4 ref={stepHeading} tabIndex={-1}>
              How do you want to start?
            </h4>
            <TextField
              label="Theme name"
              value={draft.name}
              maxLength={CUSTOM_THEME_NAME_MAX}
              onChange={(event) => setDraft((current) => ({ ...current, name: event.target.value }))}
            />
            <div className="theme-builder-starts" role="radiogroup" aria-label="Starting point">
              {(
                [
                  ["color", "From one color", "Pick a color you like. Mosaic builds the rest around it."],
                  ["palette", "From a palette", "Copy a preset or one of your themes, then change what you want."],
                  ["import", "Import a theme", "Paste theme code someone shared, or choose a .json file."],
                ] as const
              ).map(([value, label, hint]) => (
                <label key={value} className="theme-builder-start" data-selected={start === value}>
                  <input
                    type="radio"
                    name={`${headingId}-start`}
                    checked={start === value}
                    onChange={() => {
                      setStart(value);
                      if (value === "color") startFrom(paletteFromColor(seed));
                      if (value === "palette") {
                        const palette = findPalette(source, customThemes);
                        startFrom({ light: palette.light, dark: palette.dark }, true);
                      }
                    }}
                  />
                  <strong>{label}</strong>
                  <small>{hint}</small>
                </label>
              ))}
            </div>
            {start === "color" && (
              <div className="theme-builder-option">
                <span className="custom-theme-label">Your color</span>
                <ColorField
                  label="Starting color"
                  value={seed}
                  onChange={(value) => {
                    setSeed(value);
                    startFrom(paletteFromColor(value));
                  }}
                />
              </div>
            )}
            {start === "palette" && (
              <div className="theme-builder-option">
                <label className="custom-theme-label" htmlFor={`${headingId}-source`}>
                  Palette
                </label>
                <select
                  id={`${headingId}-source`}
                  className="mds-input"
                  value={source}
                  onChange={(event) => {
                    setSource(event.target.value);
                    const palette = findPalette(event.target.value, customThemes);
                    startFrom({ light: palette.light, dark: palette.dark }, true);
                  }}
                >
                  {[...COLOR_THEMES, ...customThemes].map((palette) => (
                    <option key={palette.id} value={palette.id}>
                      {palette.name}
                    </option>
                  ))}
                </select>
              </div>
            )}
            {start === "import" && (
              <div className="theme-builder-import">
                <TextArea
                  label="Theme code"
                  rows={6}
                  spellCheck={false}
                  value={code}
                  error={importError ?? undefined}
                  onChange={(event) => {
                    setCode(event.target.value);
                    setImportError(null);
                  }}
                />
                <input
                  ref={fileInput}
                  type="file"
                  accept=".json,application/json"
                  hidden
                  onChange={(event) => {
                    const file = event.target.files?.[0];
                    event.target.value = "";
                    if (!file) return;
                    void file.text().then((text) => {
                      setCode(text);
                      importCode(text);
                    });
                  }}
                />
                <Button variant="secondary" onClick={() => fileInput.current?.click()}>
                  <Upload aria-hidden="true" /> Choose file…
                </Button>
              </div>
            )}
            <ThemePreview colors={draft.light} mode="light" />
          </>
        )}

        {step === 1 && (
          <>
            <h4 ref={stepHeading} tabIndex={-1}>
              Pick the light mode colors
            </h4>
            <p className="mds-hint">Used when Mosaic is light. The preview shows each change right away.</p>
            <ColorsStep mode="light" colors={draft.light} onChange={(key, value) => setColor("light", key, value)} />
            <ContrastWarnings theme={draft} modes={["light"]} />
          </>
        )}

        {step === 2 && (
          <>
            <h4 ref={stepHeading} tabIndex={-1}>
              Check the dark mode colors
            </h4>
            <p className="mds-hint">
              Mosaic suggested these from your light colors. Change anything, or suggest them again.
            </p>
            <div className="custom-theme-actions">
              <Button
                variant="secondary"
                onClick={() => {
                  setDraft((current) => ({ ...current, dark: deriveCounterpart(current.light, "dark") }));
                  setDarkEdited(false);
                }}
              >
                <Wand2 aria-hidden="true" /> Suggest again from light
              </Button>
            </div>
            <ColorsStep mode="dark" colors={draft.dark} onChange={(key, value) => setColor("dark", key, value)} />
            <ContrastWarnings theme={draft} modes={["dark"]} />
          </>
        )}

        {step === 3 && (
          <>
            <h4 ref={stepHeading} tabIndex={-1}>
              Review “{draft.name.trim() || "My theme"}”
            </h4>
            <div className="theme-builder-previews">
              <ThemePreview colors={draft.light} mode="light" />
              <ThemePreview colors={draft.dark} mode="dark" />
            </div>
            <ContrastWarnings theme={draft} />
            <div className="custom-theme-actions">
              <Button
                variant="primary"
                disabled={full}
                onClick={() => {
                  if (addCustomTheme({ ...draft, name: draft.name.trim() || "My theme" })) onClose();
                }}
              >
                <Check aria-hidden="true" /> Save and use theme
              </Button>
              <Button variant="secondary" onClick={() => copy(themeCode(draft))}>
                <ClipboardCopy aria-hidden="true" /> Copy theme code
              </Button>
            </div>
            {full && (
              <p className="mds-hint">You can keep up to {MAX_CUSTOM_THEMES} custom themes. Delete one first.</p>
            )}
            {copied && (
              <p className="mds-hint" role="status">
                {copied}
              </p>
            )}
          </>
        )}
      </div>

      <footer className="theme-builder-foot">
        <Button variant="secondary" onClick={() => (step === 0 ? onClose() : goTo(step - 1))}>
          <ArrowLeft aria-hidden="true" /> {step === 0 ? "Cancel" : "Back"}
        </Button>
        {step < STEPS.length - 1 && (
          <Button variant="primary" onClick={() => goTo(step + 1)}>
            Next: {STEPS[step + 1]} <ArrowRight aria-hidden="true" />
          </Button>
        )}
      </footer>
    </section>
  );
}
