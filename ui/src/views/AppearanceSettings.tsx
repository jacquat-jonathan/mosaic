import { useId, useState, type CSSProperties, type ReactNode } from "react";
import { Plus, RotateCcw, Wand2 } from "lucide-react";
import { Button, IconButton, SegmentedControl, SettingRow, SettingsGroup } from "../design-system/components";
import { DEFAULT_PREFS, NOTE_SIZE_MAX, NOTE_SIZE_MIN, useSettings } from "../state/settings";
import { useUi } from "../state/ui";
import { DesignSystemScope } from "./DesignSystemScope";
import {
  COLOR_THEMES,
  type ColorTheme,
  findPalette,
  MAX_CUSTOM_THEMES,
  type PaletteDefinition,
  paletteDescription,
  paletteName,
} from "../colorThemes";
import { duplicateTheme } from "../state/customThemes";
import { CustomCssSettings } from "./CustomCssSettings";
import { CustomThemeEditor } from "./CustomThemeEditor";
import { ThemeBuilder } from "./ThemeBuilder";
import "./appearanceSettings.css";
import { t, tc, tx } from "../i18n";

const APPEARANCE_KEYS = [
  "theme",
  "colorTheme",
  "noteSize",
  "noteWidth",
  "noteFont",
  "codeFont",
  "lineSpacing",
  "headingScale",
  "accent",
  "uiScale",
  "density",
] as const;
type AppearanceKey = (typeof APPEARANCE_KEYS)[number];
type ControlProps = { id: string; "aria-describedby"?: string };

function AppearanceRow({
  name,
  label,
  hint,
  grouped = false,
  children,
}: {
  name: AppearanceKey;
  label: string;
  hint?: string;
  grouped?: boolean;
  children(props: ControlProps): ReactNode;
}) {
  const id = useId();
  const hintId = hint ? `${id}-hint` : undefined;
  return (
    <SettingRow label={label} hint={hint} controlId={grouped ? undefined : id} hintId={hintId}>
      {children({ id, "aria-describedby": hintId })}
      <IconButton
        label={t("Reset {label}", { label })}
        onClick={() => useSettings.getState().set(name, DEFAULT_PREFS[name])}
      >
        <RotateCcw aria-hidden="true" />
      </IconButton>
    </SettingRow>
  );
}

function RangePreference({
  name,
  label,
  hint,
  min,
  max,
  step = 1,
}: {
  name: "noteSize" | "lineSpacing" | "headingScale" | "uiScale";
  label: string;
  hint?: string;
  min: number;
  max: number;
  step?: number;
}) {
  const value = useSettings((s) => s[name]);
  const text =
    name === "noteSize" ? `${value}px` : name === "lineSpacing" ? String(value) : `${Math.round(value * 100)}%`;
  return (
    <AppearanceRow name={name} label={label} hint={hint}>
      {(control) => (
        <div className="appearance-range">
          <input
            {...control}
            className="mds-range"
            type="range"
            min={min}
            max={max}
            step={step}
            value={value}
            aria-valuetext={text}
            onChange={(event) => useSettings.getState().set(name, Number(event.target.value))}
          />
          <output htmlFor={control.id}>{text}</output>
        </div>
      )}
    </AppearanceRow>
  );
}

function PaletteOption({ palette, name, selected }: { palette: PaletteDefinition; name: string; selected: boolean }) {
  return (
    <label className="color-theme-option" data-selected={selected}>
      <input
        type="radio"
        name={name}
        value={palette.id}
        aria-label={paletteName(palette)}
        checked={selected}
        onChange={() => useSettings.getState().set("colorTheme", palette.id as ColorTheme)}
      />
      <span className="color-theme-swatches" aria-hidden="true">
        {(["light", "dark"] as const).map((mode) => (
          <span
            key={mode}
            className="color-theme-swatch"
            style={
              {
                "--swatch-bg": palette[mode].bg,
                "--swatch-side": palette[mode].side,
                "--swatch-text": palette[mode].text,
                "--swatch-accent": palette[mode].accent,
              } as CSSProperties
            }
          >
            <span />
            <i />
            <i />
            <b />
          </span>
        ))}
      </span>
      <strong>{paletteName(palette)}</strong>
      <small>{paletteDescription(palette)}</small>
    </label>
  );
}

function ColorThemePicker({ onOpenBuilder }: { onOpenBuilder(): void }) {
  const selected = useSettings((state) => state.colorTheme);
  const customThemes = useSettings((state) => state.customThemes);
  const id = useId();
  const editing = customThemes.find((theme) => theme.id === selected);
  return (
    <section className="color-theme-setting" aria-labelledby={`${id}-label`}>
      <div className="color-theme-heading">
        <h3 id={`${id}-label`}>{t("Color theme")}</h3>
        <IconButton
          label={t("Reset Color theme")}
          onClick={() => useSettings.getState().set("colorTheme", DEFAULT_PREFS.colorTheme)}
        >
          <RotateCcw aria-hidden="true" />
        </IconButton>
      </div>
      <p className="mds-hint" id={`${id}-hint`}>
        {t("Each palette has light and dark colors. System follows macOS.")}
      </p>
      <div
        className="color-theme-options"
        role="radiogroup"
        aria-label={t("Color theme")}
        data-focus-target="color-theme"
        aria-describedby={`${id}-hint`}
      >
        {COLOR_THEMES.map((palette) => (
          <PaletteOption key={palette.id} palette={palette} name={id} selected={selected === palette.id} />
        ))}
        {customThemes.map((theme) => (
          <PaletteOption
            key={theme.id}
            palette={{ ...theme, description: t("Custom theme") }}
            name={id}
            selected={selected === theme.id}
          />
        ))}
      </div>
      <div className="custom-theme-start">
        <Button
          variant="primary"
          data-theme-builder-opener=""
          disabled={customThemes.length >= MAX_CUSTOM_THEMES}
          onClick={onOpenBuilder}
        >
          <Wand2 aria-hidden="true" /> {t("Open theme builder")}
        </Button>
        <Button
          variant="secondary"
          disabled={customThemes.length >= MAX_CUSTOM_THEMES}
          onClick={() =>
            duplicateTheme(selected, editing ? undefined : t("My {name}", { name: paletteName(findPalette(selected)) }))
          }
        >
          <Plus aria-hidden="true" /> {t("New custom theme")}
        </Button>
        <span className="mds-hint">
          {customThemes.length >= MAX_CUSTOM_THEMES
            ? t("You can keep up to {MAX_CUSTOM_THEMES} custom themes.", { MAX_CUSTOM_THEMES })
            : t("The builder guides you step by step. New custom theme copies the selected palette to edit here.")}
        </span>
      </div>
      {editing && <CustomThemeEditor key={editing.id} theme={editing} />}
    </section>
  );
}

export function AppearanceSettings() {
  const s = useSettings();
  const [builder, setBuilder] = useState(false);
  if (builder)
    return (
      <DesignSystemScope className="appearance-settings">
        <ThemeBuilder
          onClose={() => {
            setBuilder(false);
            // The opener was unmounted with the Appearance page; focus the new one.
            // It is disabled once the last custom theme slot is used: fall back to the checked palette.
            requestAnimationFrame(() => {
              const opener = document.querySelector<HTMLButtonElement>("[data-theme-builder-opener]");
              const target =
                opener && !opener.disabled
                  ? opener
                  : document.querySelector<HTMLElement>('[data-focus-target="color-theme"] input:checked');
              target?.focus({ preventScroll: false });
            });
          }}
        />
      </DesignSystemScope>
    );
  return (
    <DesignSystemScope className="appearance-settings" role="group" aria-label={t("Appearance preferences")}>
      <SettingsGroup title={t("Theme")} description={t("App-wide · Color mode, palette and accent")}>
        <AppearanceRow
          name="theme"
          label={t("Theme")}
          hint={t("System follows macOS. Open diagrams, canvases and drawings switch colours right away.")}
          grouped
        >
          {(control) => (
            <SegmentedControl
              {...control}
              label={t("Theme")}
              value={s.theme}
              onChange={(value) => s.set("theme", value)}
              options={[
                { value: "system", label: t("System") },
                { value: "light", label: t("Light") },
                { value: "dark", label: t("Dark") },
              ]}
            />
          )}
        </AppearanceRow>
        <ColorThemePicker onOpenBuilder={() => setBuilder(true)} />
        <AppearanceRow
          name="accent"
          label={t("Accent color")}
          hint={t(
            "Theme default uses the palette's own accent. Blue, Green, Violet and Amber replace it in every palette; High contrast uses stronger shades of them.",
          )}
        >
          {(control) => (
            <select
              {...control}
              className="mds-input"
              value={s.accent}
              onChange={(event) => s.set("accent", event.target.value as typeof s.accent)}
            >
              <option value="theme">{t("Theme default")}</option>
              <option value="blue">{t("Blue")}</option>
              <option value="green">{t("Green")}</option>
              <option value="violet">{t("Violet")}</option>
              <option value="amber">{t("Amber")}</option>
            </select>
          )}
        </AppearanceRow>
      </SettingsGroup>
      <SettingsGroup title={t("Reading")} description={t("App-wide · Note typography and width")}>
        <RangePreference
          name="noteSize"
          label={t("Note text size")}
          hint={t("Text size in Markdown notes.")}
          min={NOTE_SIZE_MIN}
          max={NOTE_SIZE_MAX}
        />
        <AppearanceRow
          name="noteWidth"
          label={t("Note width")}
          hint={t(
            "How wide the text of a note gets. Full uses the whole pane; the others keep lines comfortable to read.",
          )}
          grouped
        >
          {(control) => (
            <SegmentedControl
              {...control}
              label={t("Note width")}
              value={s.noteWidth}
              onChange={(value) => s.set("noteWidth", value)}
              options={[
                { value: "narrow", label: t("Narrow") },
                { value: "medium", label: tc("note width", "Medium") },
                { value: "wide", label: t("Wide") },
                { value: "full", label: tc("note width", "Full") },
              ]}
            />
          )}
        </AppearanceRow>
        <p className="mds-hint appearance-note">
          {t("App-wide · Fonts stay local. If a font is not installed, Mosaic uses the system fallback.")}
        </p>
        {(
          [
            ["noteFont", t("Note font"), t("Use system or the name of a locally installed font, such as Georgia.")],
            [
              "codeFont",
              t("Code font"),
              t("Separate font for source and code blocks. Use system for the default monospace font."),
            ],
          ] as const
        ).map(([name, label, hint]) => (
          <AppearanceRow key={name} name={name} label={label} hint={hint}>
            {(control) => (
              <input
                {...control}
                className="mds-input"
                value={s[name]}
                onChange={(event) => s.set(name, event.target.value)}
              />
            )}
          </AppearanceRow>
        ))}
        <RangePreference name="lineSpacing" label={t("Line spacing")} min={1.3} max={2.2} step={0.1} />
        <RangePreference name="headingScale" label={t("Heading scale")} min={0.85} max={1.3} step={0.05} />
      </SettingsGroup>
      <SettingsGroup title={t("Interface")} description={t("App-wide · Control size and spacing")}>
        <RangePreference name="uiScale" label={t("Interface scale")} min={0.85} max={1.3} step={0.05} />
        <AppearanceRow name="density" label={t("Interface density")}>
          {(control) => (
            <select
              {...control}
              className="mds-input"
              value={s.density}
              onChange={(event) => s.set("density", event.target.value as typeof s.density)}
            >
              <option value="comfortable">{t("Comfortable")}</option>
              <option value="compact">{t("Compact")}</option>
            </select>
          )}
        </AppearanceRow>
      </SettingsGroup>
      <CustomCssSettings />
      <div className="appearance-preview" role="group" aria-label={t("Appearance preview")}>
        <h1>{t("A clearer workspace")}</h1>
        <h2>{t("Meeting notes")}</h2>
        <p>
          {tx("Capture ideas, connect your <link>project notes</link>, and decide what comes next.", {
            link: (text) => (
              // biome-ignore lint/a11y/useValidAnchor: a11y permanent: the theme preview's sample of how a link looks, not a link.
              <a href="#" onClick={(event) => event.preventDefault()}>
                {text}
              </a>
            ),
          })}
        </p>
        <label>
          <input type="checkbox" defaultChecked /> {t("Share the next steps")}
        </label>
        <pre>
          {/* i18n-ignore: a sample of code in the theme preview */}
          <code>const next = "Make it useful";</code>
        </pre>
      </div>
      <Button
        variant="secondary"
        onClick={(event) => {
          const opener = event.currentTarget;
          void useUi
            .getState()
            .ask({
              title: t("Reset Appearance?"),
              body: t(
                "Only this app-wide section returns to its defaults. Vault files, templates, permissions and history are unchanged.",
              ),
              confirmLabel: t("Reset section"),
            })
            .then((ok) => {
              if (ok) for (const key of APPEARANCE_KEYS) useSettings.getState().set(key, DEFAULT_PREFS[key]);
              if (opener.isConnected) opener.focus({ preventScroll: true });
            });
        }}
      >
        {t("Reset Appearance…")}
      </Button>
    </DesignSystemScope>
  );
}
