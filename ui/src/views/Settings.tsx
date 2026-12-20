import { lazy, Suspense, useRef, useState } from "react";
import {
  ArrowRight,
  CalendarDays,
  CalendarSync,
  FileStack,
  FolderOpen,
  Info,
  Keyboard,
  Palette,
  PanelsTopLeft,
  PenLine,
  Plug,
  X,
} from "lucide-react";
import { Button, IconButton, TextField } from "../design-system/components";
import { useUi, type SettingsSection } from "../state/ui";
import { useWorkspace } from "../state/workspace";
import { TemplatesSettings } from "./TemplatesSettings";
import { AppearanceSettings } from "./AppearanceSettings";
import { EditorFilesSettings } from "./EditorFilesSettings";
import { VaultFoldersSettings } from "./VaultFoldersSettings";
import { DesignSystemScope } from "./DesignSystemScope";
import "./settingsNavigation.css";
import { WorkspaceSettings } from "./WorkspaceSettings";
import { CalendarLinksSettings } from "./CalendarLinksSettings";
import { ShortcutsSettings } from "./ShortcutsSettings";
import { AboutSettings } from "./AboutSettings";
import { ConnectAiSection } from "./ConnectAi";
import { englishOf, msg, msgc, t, type MessageKey } from "../i18n";

// Calendar accounts come with their own code and styles, loaded when the section is first opened.
const CalendarAccounts = lazy(() => import("./calendarAccounts/CalendarAccounts"));

type SectionInfo = { id: SettingsSection; label: MessageKey; icon: typeof Palette; description: MessageKey };

const SECTION_GROUPS: { id: string; label: MessageKey; sections: SectionInfo[] }[] = [
  {
    id: "personal",
    label: msg("Personal"),
    sections: [
      {
        id: "appearance",
        label: msg("Appearance"),
        icon: Palette,
        description: msg("Colors, themes, type and density."),
      },
      {
        id: "editor",
        label: msg("Editor & files"),
        icon: PenLine,
        description: msg("Writing aids, trash and HTML previews."),
      },
    ],
  },
  {
    id: "vault",
    label: msg("Vault"),
    sections: [
      {
        id: "vault",
        label: msg("Vault folders"),
        icon: FolderOpen,
        description: msg("Where daily notes and new files go."),
      },
      {
        id: "templates",
        label: msg("Templates"),
        icon: FileStack,
        description: msg("Starters and default templates."),
      },
      {
        id: "calendar",
        label: msg("Calendar & note links"),
        icon: CalendarDays,
        description: msg("Week start and link style."),
      },
      {
        id: "accounts",
        label: msg("Calendar accounts"),
        icon: CalendarSync,
        description: msg("Two-way sync with iCloud, Fastmail, Nextcloud, Google and other calendars."),
      },
    ],
  },
  {
    id: "app",
    label: msg("App"),
    sections: [
      {
        id: "workspace",
        label: msg("Workspace"),
        icon: PanelsTopLeft,
        description: msg("Startup, panels and the left bar."),
      },
      {
        id: "ai",
        label: msg("Connections & safety"),
        icon: Plug,
        description: msg("Claude connections and permissions."),
      },
      { id: "shortcuts", label: msg("Shortcuts"), icon: Keyboard, description: msg("Keyboard bindings.") },
      { id: "about", label: msg("About & updates"), icon: Info, description: msg("Version, updates and the CLI.") },
    ],
  },
];
const SECTIONS = SECTION_GROUPS.flatMap((group) => group.sections);

export function Settings() {
  const [query, setQuery] = useState("");
  const searchRef = useRef<HTMLInputElement>(null);
  const section = useUi((s) => s.settings) ?? "appearance";
  const close = () => {
    const ws = useWorkspace.getState();
    ws.closeTab(ws.focused, "mosaic:settings");
  };
  const current = SECTIONS.find((s) => s.id === section) ?? SECTIONS[0];
  // A section is found by its words in the interface's language and in English.
  const matches = SECTIONS.filter((s) => {
    const words = SETTING_WORDS[s.id];
    return `${t(s.label)} ${s.label} ${words ? `${t(words)} ${englishOf(words)}` : ""}`
      .toLowerCase()
      .includes(query.toLowerCase());
  });
  return (
    <div className="settings-workspace">
      {/** biome-ignore lint/a11y/noNoninteractiveElementInteractions: a11y baseline */}
      <div className="settings" role="region" aria-label={t("Settings")} onMouseDown={(e) => e.stopPropagation()}>
        <DesignSystemScope as="nav" className="settings-nav" aria-label={t("Settings sections")}>
          <h2>{t("Settings")}</h2>
          <TextField
            ref={searchRef}
            label={t("Search")}
            aria-label={t("Search settings")}
            placeholder={t("Search settings…")}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          {!!query && (
            <div className="settings-search-results" role="region" aria-label={t("Settings search results")}>
              {matches.map((s) => (
                <Button
                  key={s.id}
                  onClick={() => {
                    useUi.getState().openSettings(s.id);
                    setQuery("");
                    searchRef.current?.focus({ preventScroll: true });
                  }}
                >
                  <span>{t(s.label)}</span>
                  <ArrowRight aria-hidden="true" />
                </Button>
              ))}
              {matches.length === 0 && <p role="status">{t("No matching settings.")}</p>}
            </div>
          )}
          {SECTION_GROUPS.map((group) => (
            <div key={group.id} className="settings-nav-group">
              <div className="settings-nav-label" aria-hidden="true">
                {t(group.label)}
              </div>
              {group.sections.map((s) => (
                <Button
                  key={s.id}
                  aria-current={s.id === section ? "page" : undefined}
                  onClick={() => useUi.getState().openSettings(s.id)}
                >
                  <span className="settings-nav-icon" aria-hidden="true">
                    <s.icon />
                  </span>
                  <span>{t(s.label)}</span>
                </Button>
              ))}
            </div>
          ))}
        </DesignSystemScope>
        <section className="settings-body">
          <DesignSystemScope as="header" className="settings-head">
            <span className="settings-head-icon" aria-hidden="true">
              <current.icon />
            </span>
            <div className="settings-head-text">
              <h2>{t(current.label)}</h2>
              <p>{t(current.description)}</p>
            </div>
            <IconButton label={t("Close settings")} onClick={close}>
              <X aria-hidden="true" />
            </IconButton>
          </DesignSystemScope>
          <div className="settings-scroll">
            <div className="settings-content">
              {section === "appearance" && <AppearanceSettings />}
              {section === "editor" && <EditorFilesSettings />}
              {section === "vault" && <VaultFoldersSettings />}
              {section === "templates" && <TemplatesSettings />}
              {section === "calendar" && <CalendarLinksSettings />}
              {section === "accounts" && (
                <Suspense
                  fallback={
                    <p className="mds-hint" role="status">
                      {t("Loading calendar accounts…")}
                    </p>
                  }
                >
                  <CalendarAccounts />
                </Suspense>
              )}
              {section === "workspace" && <WorkspaceSettings />}
              {section === "ai" && <ConnectAiSection />}
              {section === "shortcuts" && <ShortcutsSettings />}
              {section === "about" && <AboutSettings />}
            </div>
          </div>
        </section>
      </div>
    </div>
  );
}
/** Words a search finds each section by, besides its name (the interface's language and English). */
const SETTING_WORDS: Partial<Record<SettingsSection, MessageKey>> = {
  appearance: msgc(
    "settings search words",
    "theme palette classic paper forest ocean dusk sepia rosé rose glacier midnight oled black sunset mint sand slate ember meadow aurora mono high contrast custom theme builder create own colors import export share wizard system light dark note text size width font code font line spacing heading scale accent color interface scale density preview local fallback",
  ),
  editor: msgc(
    "settings search words",
    "spellcheck spelling language source line numbers trash confirmation HTML preview scripts internet network external resources vault security",
  ),
  vault: msgc(
    "settings search words",
    "agents daily notes enable disable file name format folder template new notes attachments folder colors creation discovery current root fixed missing create folder hidden files dotfiles dot .claude .github backup back up export recovery copy encrypt encrypted passphrase password",
  ),
  templates: msgc("settings search words", "templates defaults folder assignments rules starters preview"),
  calendar: msgc(
    "settings search words",
    "week starts monday sunday new link syntax wiki markdown open note links new tab",
  ),
  accounts: msgc(
    "settings search words",
    "calendar accounts sync two-way CalDAV iCloud Fastmail Nextcloud Google sign in app password reconnect conflicts deletions read-only",
  ),
  workspace: msgc(
    "settings search words",
    "language interface translation startup destination restore previous plan today specific note sidebar context panel visibility default width left bar rail icons order reorder hide show buttons customize",
  ),
  shortcuts: msgc("settings search words", "keyboard shortcuts bindings"),
  about: msgc(
    "settings search words",
    "version updates automatic check download installation CLI release notes history changelog what's new source feature tour guide onboarding",
  ),
  ai: msgc("settings search words", "connections permissions review safety Claude MCP"),
};
