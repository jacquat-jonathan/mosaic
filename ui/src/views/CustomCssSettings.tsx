// Settings › Appearance › Custom CSS: the user's own stylesheet (customCss.ts applies and filters it).

import { useEffect, useId, useRef, useState } from "react";
import { Notice, SettingRow, SettingsGroup, Switch, TextArea } from "../design-system/components";
import { CUSTOM_CSS_MAX_BYTES, cssBytes, useCustomCssStatus } from "../customCss";
import { useSettings } from "../state/settings";
import "./customCssSettings.css";

/** How long typing pauses before the stylesheet is saved and applied. */
export const CUSTOM_CSS_DEBOUNCE_MS = 300;

const kb = (bytes: number) => `${Math.ceil(bytes / 1024)} KB`;
const used = (bytes: number) => (bytes < 1024 ? `${bytes} bytes` : `${(bytes / 1024).toFixed(1)} KB`);

/** Saves (and so applies) the stylesheet; text over the cap stays in the editor only. */
function save(text: string) {
  if (cssBytes(text) <= CUSTOM_CSS_MAX_BYTES) useSettings.getState().set("customCss", text);
}

export function CustomCssSettings() {
  const stored = useSettings((s) => s.customCss);
  const enabled = useSettings((s) => s.customCssEnabled);
  const { removed, error } = useCustomCssStatus();
  const [draft, setDraft] = useState(stored);
  const pending = useRef<{ timer: ReturnType<typeof setTimeout>; text: string } | null>(null);
  const id = useId();
  const bytes = cssBytes(draft);
  const tooLong = bytes > CUSTOM_CSS_MAX_BYTES;

  // A change from elsewhere (another window) shows here unless the person is mid-edit.
  useEffect(() => {
    if (!pending.current) setDraft(stored);
  }, [stored]);

  // Leaving Settings within the pause still saves what was typed.
  useEffect(
    () => () => {
      const last = pending.current;
      if (last) {
        clearTimeout(last.timer);
        pending.current = null;
        save(last.text);
      }
    },
    [],
  );

  const edit = (text: string) => {
    setDraft(text);
    if (pending.current) clearTimeout(pending.current.timer);
    const timer = setTimeout(() => {
      pending.current = null;
      save(text);
    }, CUSTOM_CSS_DEBOUNCE_MS);
    pending.current = { timer, text };
  };

  return (
    <SettingsGroup title="Custom CSS" description="App-wide · Your own stylesheet, in every Mosaic window">
      <SettingRow
        label="Use custom CSS"
        controlId={`${id}-switch`}
        hintId={`${id}-switch-hint`}
        hint="Off keeps the text."
      >
        <Switch
          id={`${id}-switch`}
          label="Use custom CSS"
          aria-describedby={`${id}-switch-hint`}
          checked={enabled}
          onCheckedChange={(on) => useSettings.getState().set("customCssEnabled", on)}
        />
      </SettingRow>
      <div className="custom-css-editor">
        <TextArea
          label="Stylesheet"
          className="custom-css-text"
          rows={12}
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          placeholder={":root {\n  --note-size: 17px !important;\n}"}
          value={draft}
          onChange={(event) => edit(event.target.value)}
          hint={`${used(bytes)} of ${kb(CUSTOM_CSS_MAX_BYTES)}`}
          error={tooLong ? `Longer than ${kb(CUSTOM_CSS_MAX_BYTES)}: shorten it to save and apply it.` : undefined}
        />
        <p className="mds-hint">
          Ignored: <code>@import</code> and <code>url()</code> other than <code>data:</code> URLs, so nothing is loaded
          from the internet. Rely on the design tokens listed in the README; class names may change between versions. If
          a stylesheet makes Mosaic hard to use, choose View › Turn Off Custom CSS.
        </p>
        {enabled && removed > 0 && (
          <Notice tone="warning">
            {removed === 1
              ? "1 declaration that would load a file was removed."
              : `${removed} declarations or rules that would load a file were removed.`}
          </Notice>
        )}
        {enabled && error && <Notice tone="error">{error}</Notice>}
      </div>
    </SettingsGroup>
  );
}
