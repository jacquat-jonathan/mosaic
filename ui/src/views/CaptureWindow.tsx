// The quick capture window (src-tauri/src/capture.rs): type, pick where it goes, ↵.

import { useEffect, useRef, useState } from "react";
import { Notice, SegmentedControl } from "../design-system/components";
import { CAPTURE_TARGETS, capture, lastTarget, rememberTarget, type CaptureTarget } from "../capture";
import { api } from "../ipc/api";
import { errorMessage } from "../ipc/types";
import { DesignSystemScope } from "./DesignSystemScope";
import "./captureWindow.css";
import { t, tc } from "../i18n";

/** How long "Added to …" shows before the window goes away. */
export const CONFIRM_MS = 700;

/**
 * The text not captured yet, kept for this run of the app. Hiding the window keeps it; so does the
 * reload that changes the interface language (`i18n/listen.ts` reloads quick capture when hidden).
 */
export const DRAFT_KEY = "mosaic:capture-draft";
const readDraft = () => {
  try {
    return sessionStorage.getItem(DRAFT_KEY) ?? "";
  } catch {
    return "";
  }
};
const keepDraft = (text: string) => {
  try {
    if (text) sessionStorage.setItem(DRAFT_KEY, text);
    else sessionStorage.removeItem(DRAFT_KEY);
  } catch {
    // Without storage the draft lives as long as the page, as before.
  }
};

export function CaptureWindow({ now = () => new Date() }: { now?: () => Date }) {
  const [text, setText] = useState(readDraft);
  const [target, setTarget] = useState<CaptureTarget>(lastTarget);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<{ tone: "neutral" | "warning" | "error"; text: string } | null>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  useEffect(() => keepDraft(text), [text]);

  // The window is only hidden between captures: each time it comes back, the cursor goes to the text.
  useEffect(() => {
    const focus = () => {
      setNotice((n) => (n?.tone === "neutral" ? null : n));
      input.current?.focus();
    };
    focus();
    window.addEventListener("focus", focus);
    return () => window.removeEventListener("focus", focus);
  }, []);

  const pick = (next: CaptureTarget) => {
    setTarget(next);
    rememberTarget(next);
  };

  const save = async () => {
    if (saving || !text.trim()) return;
    setSaving(true);
    const warnings: string[] = [];
    try {
      const done = await capture(target, text, now(), (w) => warnings.push(w));
      setText("");
      if (warnings.length) {
        setNotice({ tone: "warning", text: `${done} ${warnings.join(" ")}` });
      } else {
        setNotice({ tone: "neutral", text: done });
        setTimeout(() => void api.hideCapture(), CONFIRM_MS);
      }
    } catch (e) {
      setNotice({ tone: "error", text: errorMessage(e) });
    } finally {
      setSaving(false);
      input.current?.focus();
    }
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      void api.hideCapture();
    } else if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void save();
    } else if (e.metaKey && !e.shiftKey && !e.altKey && /^Digit[1-3]$/.test(e.code)) {
      e.preventDefault();
      pick(CAPTURE_TARGETS[Number(e.code.slice(-1)) - 1].value);
    }
  };

  return (
    <DesignSystemScope as="main" className="capture-window" onKeyDown={onKeyDown}>
      <div className="capture-drag" data-tauri-drag-region />
      <textarea
        ref={input}
        className="mds-input capture-text"
        aria-label={t("Thought to capture")}
        placeholder={target === "task" ? t("New task (first line is the title)") : t("Capture a thought…")}
        value={text}
        // Not `disabled`: that would take the focus, and the keys with it, away from the form.
        readOnly={saving}
        onChange={(e) => {
          setText(e.target.value);
          if (notice?.tone !== "warning") setNotice(null);
        }}
      />
      <div className="capture-footer">
        <SegmentedControl
          label={t("Capture to")}
          value={target}
          options={CAPTURE_TARGETS.map((target) => ({ ...target, label: t(target.label) }))}
          onChange={pick}
        />
        <span
          className="mds-hint capture-keys"
          title={tc("keyboard hint", "↵ save · ⇧↵ new line · ⌘1–3 where it goes · esc close")}
        >
          {tc("keyboard hint", "↵ save · ⌘1–3 where · esc close")}
        </span>
      </div>
      {notice && <Notice tone={notice.tone}>{notice.text}</Notice>}
    </DesignSystemScope>
  );
}
