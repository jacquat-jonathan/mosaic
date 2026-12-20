// App preferences shown in Settings. They live in the app's own storage (never the vault) and apply
// immediately.

import { create } from "zustand";
import {
  applyColorTheme,
  isColorTheme,
  sanitizeCustomThemes,
  type Accent,
  type ColorTheme,
  type CustomTheme,
} from "../colorThemes";
import { applyCustomCss, fitsCustomCssCap } from "../customCss";
import { inTauri } from "../ipc/api";
import { DEFAULT_RAIL, sanitizeRail, type RailLayout } from "../rail";
import { DEFAULT_LANGUAGE, isInterfaceLanguage, type InterfaceLanguage } from "../i18n/languages";

export type Theme = "system" | "light" | "dark";

export type NoteWidth = "narrow" | "medium" | "wide" | "full";
/** Max width of a note's text column, per setting. */
export const NOTE_WIDTHS: Record<NoteWidth, string> = {
  narrow: "640px",
  medium: "760px",
  wide: "1040px",
  full: "none",
};

export interface Prefs {
  noteFont: string;
  codeFont: string;
  lineSpacing: number;
  headingScale: number;
  colorTheme: ColorTheme;
  /** Palettes the user made; `colorTheme` may name one of them. */
  customThemes: CustomTheme[];
  accent: Accent;
  /** The user's own stylesheet (Settings › Appearance › Custom CSS), at most CUSTOM_CSS_MAX_BYTES. */
  customCss: string;
  /** Whether `customCss` is applied; off keeps the text. */
  customCssEnabled: boolean;
  uiScale: number;
  density: "comfortable" | "compact";
  sourceLineNumbers: boolean;
  weekStart: "monday" | "sunday";
  openLinksNewTab: boolean;
  startup: "restore" | "today" | "note";
  sidebarVisible: boolean;
  sidebarWidth: number;
  contextVisible: boolean;
  contextWidth: number;
  theme: Theme;
  /** Note text size in px. */
  noteSize: number;
  /** How wide notes may get: a comfortable line length, or the full pane. */
  noteWidth: NoteWidth;
  spellcheck: boolean;
  /** The spell checker's language (an NSSpellChecker identifier such as "en_GB"); "" = Automatic. */
  spellcheckLanguage: string;
  /** Where ⌘N and the "New note" button put new notes. */
  newNoteLocation: "root" | "current";
  /** Ask before moving files to the Trash. */
  confirmTrash: boolean;
  /** Canvases show the minimap (bottom right). */
  canvasMinimap: boolean;
  /** Canvas cards snap to the 24px grid when moved or resized. */
  canvasSnapToGrid: boolean;
  autoCheckUpdates: boolean;
  autoDownloadUpdates: boolean;
  /** A release the person chose to skip: the launch prompt stays quiet for it (newer ones still prompt). */
  skippedUpdateVersion: string;
  /** Send macOS notifications for workflow results, reviews, due tasks, upcoming events and updates. */
  nativeNotifications: boolean;
  /** Folder for daily notes (vault-relative, "" = root). */
  dailyFolder: string;
  /** Note copied into each new daily note, with {{date}}, {{title}}, {{weekday}}, {{time}} filled in. */
  dailyTemplate: string;
  /** Claude Code model alias for chat; empty lets Claude Code choose its default. */
  chatModel: "" | "sonnet" | "opus" | "haiku";
  /** Shortcuts changed in Settings › Shortcuts: command id → keys, or null for "no shortcut". */
  shortcuts: Record<string, ShortcutKeys | null>;
  /** Order and visibility of the left bar's items. */
  rail: RailLayout;
  /** Colours last applied on a canvas, newest first: a preset number ("1"–"6") or a hex colour. */
  recentColors: string[];
  /** The interface's language (Settings › Workspace). Changing it reloads every window (i18n/apply.ts). */
  interfaceLanguage: InterfaceLanguage;
}

/** Same shape as `Keys` in commands.ts (kept here so settings don't import the command registry). */
export interface ShortcutKeys {
  code: string;
  meta?: boolean;
  shift?: boolean;
  alt?: boolean;
}

const isKeys = (v: unknown): v is ShortcutKeys =>
  !!v && typeof v === "object" && typeof (v as ShortcutKeys).code === "string";

export const DEFAULT_PREFS: Prefs = {
  noteFont: "system",
  codeFont: "system",
  lineSpacing: 1.7,
  headingScale: 1,
  colorTheme: "classic",
  customThemes: [],
  accent: "theme",
  customCss: "",
  customCssEnabled: true,
  uiScale: 1,
  density: "comfortable",
  sourceLineNumbers: false,
  weekStart: "monday",
  openLinksNewTab: false,
  startup: "restore",
  sidebarVisible: true,
  sidebarWidth: 260,
  contextVisible: true,
  contextWidth: 280,
  theme: "system",
  noteSize: 16,
  noteWidth: "medium",
  spellcheck: true,
  spellcheckLanguage: "",
  newNoteLocation: "current",
  confirmTrash: true,
  canvasMinimap: true,
  canvasSnapToGrid: false,
  autoCheckUpdates: true,
  autoDownloadUpdates: false,
  skippedUpdateVersion: "",
  nativeNotifications: true,
  dailyFolder: "Daily",
  dailyTemplate: "",
  chatModel: "",
  shortcuts: {},
  rail: DEFAULT_RAIL,
  recentColors: [],
  interfaceLanguage: DEFAULT_LANGUAGE,
};

/** How many recent canvas colours are kept. */
export const RECENT_COLORS_MAX = 6;
const isCanvasColor = (v: unknown): v is string =>
  typeof v === "string" && /^(?:[1-6]|#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8}))$/i.test(v);

/** "" (Automatic) or something shaped like a spell checker language identifier: "en", "de_CH", "zh_Hans". */
export const isSpellcheckLanguage = (v: unknown): v is string =>
  typeof v === "string" && (v === "" || /^[A-Za-z]{2,3}(?:[_-][A-Za-z0-9]{1,8}){0,3}$/.test(v));

export const NOTE_SIZE_MIN = 13;
export const NOTE_SIZE_MAX = 22;
const KEY = "mosaic:settings";

/** Keeps known keys of the right type from stored JSON, falling back to defaults for anything else. */
export function sanitize(raw: unknown): Prefs {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const pick = <K extends keyof Prefs>(k: K, ok: (v: unknown) => boolean): Prefs[K] =>
    ok(r[k]) ? (r[k] as Prefs[K]) : DEFAULT_PREFS[k];
  const size =
    typeof r.noteSize === "number"
      ? Math.round(Math.min(NOTE_SIZE_MAX, Math.max(NOTE_SIZE_MIN, r.noteSize)))
      : DEFAULT_PREFS.noteSize;
  const customThemes = sanitizeCustomThemes(r.customThemes);
  return {
    noteFont: pick("noteFont", (v) => typeof v === "string" && v.length > 0 && v.length <= 100),
    codeFont: pick("codeFont", (v) => typeof v === "string" && v.length > 0 && v.length <= 100),
    lineSpacing: pick("lineSpacing", (v) => typeof v === "number" && v >= 1.3 && v <= 2.2),
    headingScale: pick("headingScale", (v) => typeof v === "number" && v >= 0.85 && v <= 1.3),
    colorTheme: pick("colorTheme", (v) => isColorTheme(v, customThemes)),
    customThemes,
    accent: pick("accent", (v) => ["theme", "blue", "green", "violet", "amber"].includes(String(v))),
    customCss: pick("customCss", (v) => typeof v === "string" && fitsCustomCssCap(v)),
    customCssEnabled: pick("customCssEnabled", (v) => typeof v === "boolean"),
    uiScale: pick("uiScale", (v) => typeof v === "number" && v >= 0.85 && v <= 1.3),
    density: pick("density", (v) => v === "comfortable" || v === "compact"),
    sourceLineNumbers: pick("sourceLineNumbers", (v) => typeof v === "boolean"),
    weekStart: pick("weekStart", (v) => v === "monday" || v === "sunday"),
    openLinksNewTab: pick("openLinksNewTab", (v) => typeof v === "boolean"),
    startup: pick("startup", (v) => ["restore", "today", "note"].includes(String(v))),
    sidebarVisible: pick("sidebarVisible", (v) => typeof v === "boolean"),
    contextVisible: pick("contextVisible", (v) => typeof v === "boolean"),
    sidebarWidth: pick("sidebarWidth", (v) => typeof v === "number" && v >= 180 && v <= 600),
    contextWidth: pick("contextWidth", (v) => typeof v === "number" && v >= 180 && v <= 600),
    theme: pick("theme", (v) => v === "system" || v === "light" || v === "dark"),
    noteSize: size,
    // Before 0.9.2 this was an on/off "readable line width": off means full width.
    noteWidth:
      typeof r.noteWidth === "string" && r.noteWidth in NOTE_WIDTHS
        ? (r.noteWidth as NoteWidth)
        : r.readableWidth === false
          ? "full"
          : DEFAULT_PREFS.noteWidth,
    spellcheck: pick("spellcheck", (v) => typeof v === "boolean"),
    spellcheckLanguage: pick("spellcheckLanguage", isSpellcheckLanguage),
    newNoteLocation: pick("newNoteLocation", (v) => v === "root" || v === "current"),
    confirmTrash: pick("confirmTrash", (v) => typeof v === "boolean"),
    canvasMinimap: pick("canvasMinimap", (v) => typeof v === "boolean"),
    canvasSnapToGrid: pick("canvasSnapToGrid", (v) => typeof v === "boolean"),
    autoCheckUpdates: pick("autoCheckUpdates", (v) => typeof v === "boolean"),
    autoDownloadUpdates: pick("autoDownloadUpdates", (v) => typeof v === "boolean"),
    nativeNotifications: pick("nativeNotifications", (v) => typeof v === "boolean"),
    skippedUpdateVersion: pick("skippedUpdateVersion", (v) => typeof v === "string" && v.length <= 64),
    dailyFolder: pick("dailyFolder", (v) => typeof v === "string"),
    dailyTemplate: pick("dailyTemplate", (v) => typeof v === "string"),
    chatModel: pick("chatModel", (v) => v === "" || v === "sonnet" || v === "opus" || v === "haiku"),
    shortcuts:
      r.shortcuts && typeof r.shortcuts === "object"
        ? (Object.fromEntries(
            Object.entries(r.shortcuts as Record<string, unknown>).filter(([, v]) => v === null || isKeys(v)),
          ) as Prefs["shortcuts"])
        : {},
    rail: sanitizeRail(r.rail),
    recentColors: Array.isArray(r.recentColors)
      ? [...new Set(r.recentColors.filter(isCanvasColor).map((c) => c.toLowerCase()))].slice(0, RECENT_COLORS_MAX)
      : [],
    interfaceLanguage: pick("interfaceLanguage", isInterfaceLanguage),
  };
}

/** The stored interface language, read from storage now (another window may have just changed it). */
export function storedInterfaceLanguage(): InterfaceLanguage {
  return load().interfaceLanguage;
}

function load(): Prefs {
  try {
    return sanitize(JSON.parse(localStorage.getItem(KEY) ?? "null"));
  } catch {
    return DEFAULT_PREFS;
  }
}

interface SettingsState extends Prefs {
  set<K extends keyof Prefs>(key: K, value: Prefs[K]): void;
  reset(): void;
}

function persistPatch(patch: Partial<Prefs>) {
  try {
    const existing = JSON.parse(localStorage.getItem(KEY) ?? "{}");
    localStorage.setItem(KEY, JSON.stringify({ ...existing, ...patch }));
  } catch {
    /* Storage unavailable; live preferences still apply. */
  }
}
export const useSettings = create<SettingsState>((set) => ({
  ...load(),
  set: (key, value) => {
    persistPatch({ [key]: value });
    set({ [key]: value } as Partial<Prefs>);
  },
  reset: () => {
    persistPatch(DEFAULT_PREFS);
    set(DEFAULT_PREFS);
  },
}));

export function prefs(): Prefs {
  return sanitize(useSettings.getState());
}

/** Pushes preferences into the page: theme attribute, CSS variables, native window appearance. */
export function applyPrefs(p: Prefs) {
  if (typeof document === "undefined") return; // unit tests run without a page
  const root = document.documentElement;
  if (p.theme === "system") delete root.dataset.theme;
  else root.dataset.theme = p.theme;
  const dark =
    p.theme === "dark" ||
    (p.theme === "system" && (window.matchMedia?.("(prefers-color-scheme: dark)").matches ?? false));
  applyColorTheme(root, p.colorTheme, dark, p.accent, p.customThemes);
  root.style.setProperty("--note-size", `${p.noteSize}px`);
  root.style.setProperty("--note-width", NOTE_WIDTHS[p.noteWidth]);
  root.style.setProperty(
    "--font-text",
    p.noteFont === "system"
      ? ' -apple-system, BlinkMacSystemFont, "Helvetica Neue", sans-serif'
      : `${JSON.stringify(p.noteFont)}, -apple-system, sans-serif`,
  );
  root.style.setProperty(
    "--font-mono",
    p.codeFont === "system"
      ? '"SF Mono", ui-monospace, Menlo, monospace'
      : `${JSON.stringify(p.codeFont)}, ui-monospace, Menlo, monospace`,
  );
  root.style.setProperty("--note-leading", String(p.lineSpacing));
  root.style.setProperty("--heading-scale", String(p.headingScale));
  root.style.zoom = String(p.uiScale);
  root.style.setProperty("--ui-scale", String(p.uiScale));
  root.dataset.density = p.density;
  root.dataset.accent = p.accent;
  applyCustomCss(p.customCssEnabled ? p.customCss : "", document);
  if (inTauri) {
    void import("@tauri-apps/api/window").then(({ getCurrentWindow }) =>
      getCurrentWindow()
        .setTheme(p.theme === "system" ? null : p.theme)
        .catch(() => {}),
    );
  }
  window.dispatchEvent(new Event("mosaic-theme"));
}

applyPrefs(prefs());
useSettings.subscribe((s, previous) => {
  const p = sanitize(s);
  applyPrefs(p);
  try {
    const patch = Object.fromEntries(
      Object.entries(p).filter(
        ([key, value]) => JSON.stringify(previous[key as keyof Prefs]) !== JSON.stringify(value),
      ),
    );
    persistPatch(patch);
  } catch {
    // Storage unavailable: preferences last until the app quits.
  }
});

/**
 * Preferences follow changes made in another window (Settings is in the main window; quick capture
 * and notes in windows of their own share its storage): on the `storage` event, and when a window
 * comes to the front in case the event didn't reach it. Storage that can't be read changes nothing.
 */
export function syncPrefsFromStorage() {
  let stored: Prefs;
  try {
    const saved = localStorage.getItem(KEY);
    if (saved === null) return;
    stored = sanitize(JSON.parse(saved));
  } catch {
    return;
  }
  const live = useSettings.getState();
  const changed = Object.entries(stored).filter(
    ([key, value]) => JSON.stringify(live[key as keyof Prefs]) !== JSON.stringify(value),
  );
  if (changed.length) useSettings.setState(Object.fromEntries(changed) as Partial<Prefs>);
}
if (typeof window !== "undefined") {
  window.addEventListener("storage", (event) => {
    if (event.key === KEY || event.key === null) syncPrefsFromStorage();
  });
  window.addEventListener("focus", syncPrefsFromStorage);
}

// Paired palettes follow macOS without requiring another preference change.
if (typeof window !== "undefined") {
  window.matchMedia?.("(prefers-color-scheme: dark)").addEventListener?.("change", () => {
    if (prefs().theme === "system") applyPrefs(prefs());
  });
}

/** Puts `color` first in the recent canvas colours. */
export function rememberColor(color: string) {
  if (!isCanvasColor(color)) return;
  const c = color.toLowerCase();
  const recent = useSettings.getState().recentColors.filter((x) => x !== c);
  useSettings.getState().set("recentColors", [c, ...recent].slice(0, RECENT_COLORS_MAX));
}
