import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { ChevronDown, ChevronRight, Folder, RotateCcw } from "lucide-react";
import {
  Button,
  ColorPicker,
  FOLDER_COLOR_OPTIONS,
  IconButton,
  Notice,
  SettingRow,
  SettingsGroup,
  Switch,
  TextField,
} from "../design-system/components";
import { dailyPath } from "../daily";
import { ensurePlanningTemplate, planningTemplatePath } from "../dailyTemplate";
import { createVault, openVaultFolder } from "../actions";
import { api, revealInFinder } from "../ipc/api";
import { errorMessage } from "../ipc/types";
import { useUi, type Picker } from "../state/ui";
import { useVault } from "../state/vault";
import { useWorkspace } from "../state/workspace";
import {
  DEFAULT_VAULT_PREFS,
  saveVaultPreferences,
  useVaultPreferences,
  type VaultPreferences,
} from "../state/vaultPreferences";
import { BackupSettings } from "./BackupSettings";
import { DesignSystemScope } from "./DesignSystemScope";
import "./vaultFoldersSettings.css";
import { type MessageKey, msg, msgc, t, tc, tx } from "../i18n";

const FOLDER_KEYS = [
  "agents_folder",
  "daily_notes_enabled",
  "daily_folder",
  "daily_template",
  "daily_format",
  "new_note_location",
  "new_note_folder",
  "attachment_location",
  "attachment_folder",
  "show_attachments_in_tree",
  "show_hidden_files",
  "folder_colors",
] as const;
type FolderKey = Exclude<
  (typeof FOLDER_KEYS)[number],
  "show_attachments_in_tree" | "show_hidden_files" | "folder_colors" | "daily_notes_enabled" | "daily_format"
>;
const CHOICE_LABELS: Record<string, MessageKey> = {
  current: msg("Current file's folder"),
  root: msg("Vault root"),
  folder: msg("Selected folder"),
  "next-to-note": msg("Next to note"),
};

function useFolderActions(root: string | null) {
  const loadError = useVaultPreferences((s) => s.error);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pending = useRef(false);
  const [focusTarget, restoreFocus] = useState<HTMLElement | null>(null);
  const pickerOpener = useRef<HTMLElement | null>(null);
  const picker = useUi((s) => s.picker);
  const errorId = useId();
  const current = () =>
    !!root && useVaultPreferences.getState().root === root && useVault.getState().vault?.root === root;
  useEffect(() => {
    if (!picker && pickerOpener.current) {
      restoreFocus(pickerOpener.current);
      pickerOpener.current = null;
    }
  }, [picker]);
  useEffect(() => {
    if (!busy && !picker && focusTarget) {
      if (focusTarget.isConnected) focusTarget.focus({ preventScroll: true });
      restoreFocus(null);
    }
  }, [busy, picker, focusTarget]);
  const run = async (action: () => Promise<unknown>, repair = false) => {
    if (pending.current || !current() || (useVaultPreferences.getState().error && !repair)) return;
    pending.current = true;
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };
  const save = async (patch: Partial<VaultPreferences>) => {
    const opener = document.activeElement as HTMLElement | null;
    await run(async () => {
      await saveVaultPreferences(patch);
      if (patch.agents_folder !== undefined && current()) await api.mirrorAgents();
    });
    if (current() && opener && !opener.closest('dialog, [role="dialog"]')) restoreFocus(opener);
  };
  return {
    busy,
    error: error ?? loadError,
    errorId,
    loadError,
    disabled: busy || !current() || !!loadError,
    ready: current(),
    current,
    run,
    save,
    restoreFocus,
    report: (cause: unknown) => setError(errorMessage(cause)),
    pick: (opener: HTMLElement, spec: Picker) => {
      if (!current() || pending.current || useVaultPreferences.getState().error) return;
      pickerOpener.current = opener;
      useUi.getState().openPicker(spec);
    },
  };
}
type FolderActions = ReturnType<typeof useFolderActions>;

/**
 * How a path field is named inside the sentences of its picker and buttons (“Choose {label}”, “Set
 * {label}”, “Set path for {label}”, “Create {label}”): lower-case in English.
 */
const PHRASES: Partial<Record<FolderKey, MessageKey>> = {
  agents_folder: msgc("a folder setting, in “Choose…”, “Set…”, “Set path for…” and “Create…”", "agents folder"),
  daily_folder: msgc("a folder setting, in “Choose…”, “Set…”, “Set path for…” and “Create…”", "daily notes folder"),
  daily_template: msgc("a folder setting, in “Choose…”, “Set…”, “Set path for…” and “Create…”", "daily note template"),
  new_note_folder: msgc("a folder setting, in “Choose…”, “Set…”, “Set path for…” and “Create…”", "new notes folder"),
  attachment_folder: msgc(
    "a folder setting, in “Choose…”, “Set…”, “Set path for…” and “Create…”",
    "attachments folder",
  ),
};

function FolderField({
  name,
  label,
  hint,
  options,
  note = false,
  actions,
}: {
  name: FolderKey;
  label: string;
  hint?: string;
  options?: readonly string[];
  note?: boolean;
  actions: FolderActions;
}) {
  const path = useVaultPreferences((s) => String(s.value[name]));
  const entries = useVault((s) => s.entries);
  const named = PHRASES[name];
  // Every path field has its phrase; a translated label is never lower-cased (German capitalises nouns).
  const phrase = named ? t(named) : label;
  const id = useId();
  const missing =
    !options && !!path && !entries.some((entry) => entry.path === path && (note ? !entry.is_dir : entry.is_dir));
  const describedBy =
    [hint && `${id}-hint`, missing && `${id}-missing`, actions.error && actions.errorId].filter(Boolean).join(" ") ||
    undefined;
  return (
    <>
      <SettingRow label={label} hint={hint} controlId={id} hintId={`${id}-hint`}>
        {options ? (
          <select
            id={id}
            className="mds-input"
            value={path}
            aria-describedby={describedBy}
            disabled={actions.disabled}
            onChange={(event) => void actions.save({ [name]: event.target.value })}
          >
            {options.map((option) => (
              <option key={option} value={option}>
                {CHOICE_LABELS[option] ? t(CHOICE_LABELS[option]) : option}
              </option>
            ))}
          </select>
        ) : (
          <>
            <Button
              id={id}
              variant="secondary"
              // The folder's path is the vault's own.
              data-user-content={path ? true : undefined}
              aria-label={label}
              aria-describedby={describedBy}
              disabled={actions.disabled}
              onClick={(event) =>
                actions.pick(event.currentTarget, {
                  placeholder: t("Choose {label}", { label: phrase }),
                  items: [
                    ...(!note && name !== "agents_folder"
                      ? [{ id: "", label: t("Vault root") }]
                      : note
                        ? [{ id: "", label: tc("no note chosen", "None") }]
                        : []),
                    ...entries
                      .filter((entry) => (note ? !entry.is_dir && entry.path.endsWith(".md") : entry.is_dir))
                      .map((entry) => ({ id: entry.path, label: entry.path })),
                  ],
                  onPick: (item) => void actions.save({ [name]: item.id }),
                })
              }
            >
              {path || (note ? tc("no note chosen", "None") : t("Vault root"))}…
            </Button>
            {!note && (
              <Button
                variant="secondary"
                disabled={actions.disabled}
                aria-label={t("Set path for {label}", { label: phrase })}
                onClick={async (event) => {
                  const opener = event.currentTarget;
                  const next = await useUi.getState().askText({
                    title: t("Set {label}", { label: phrase }),
                    value: path,
                    placeholder: t("Vault-relative folder"),
                  });
                  if (next !== null) await actions.save({ [name]: next });
                  actions.restoreFocus(opener);
                }}
              >
                {t("Set path…")}
              </Button>
            )}
          </>
        )}
        <IconButton
          label={t("Reset {label}", { label })}
          disabled={actions.disabled}
          onClick={() => void actions.save({ [name]: DEFAULT_VAULT_PREFS[name] })}
        >
          <RotateCcw aria-hidden="true" />
        </IconButton>
      </SettingRow>
      {missing && (
        <div id={`${id}-missing`} className="vault-setting-notice">
          <Notice tone="warning">
            {note
              ? tx(
                  "Missing: <code>{path}</code>. Choose a replacement.",
                  { code: (text) => <code>{text}</code> },
                  { path },
                )
              : tx(
                  "Missing: <code>{path}</code>. Choose a replacement or <create>Create folder</create>.",
                  {
                    code: (text) => <code>{text}</code>,
                    create: (text) => (
                      <Button
                        variant="secondary"
                        disabled={actions.disabled}
                        aria-label={t("Create {label}", { label: phrase })}
                        onClick={() =>
                          void actions.run(async () => {
                            await api.mkdir(path);
                            if (actions.current()) await useVault.getState().refresh();
                          })
                        }
                      >
                        {text}
                      </Button>
                    ),
                  },
                  { path },
                )}
          </Notice>
        </div>
      )}
    </>
  );
}

/** "Use the planning template": creates the daily planning template (with the sections Morning plan
 * and End of day fill) unless it exists, and makes it the daily template. A template already in use
 * stays in the vault; switching from it is asked first. */
function PlanningTemplateRow({ actions, current }: { actions: FolderActions; current: string }) {
  const id = useId();
  const [planningPath, setPlanningPath] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    void planningTemplatePath().then((path) => live && setPlanningPath(path));
    return () => {
      live = false;
    };
  }, []);
  const inUse = !!planningPath && current.toLowerCase() === planningPath.toLowerCase();
  const use = () =>
    actions.run(async () => {
      if (current && !inUse) {
        const ok = await useUi.getState().ask({
          title: t("Use the planning template for new daily notes?"),
          body: t(
            "Your current template “{current}” stays in the vault, unchanged. New daily notes start from the planning template instead.",
            { current },
          ),
          confirmLabel: t("Use the planning template"),
        });
        if (!ok || !actions.current()) return;
      }
      const { path, created } = await ensurePlanningTemplate();
      if (!actions.current()) return;
      await saveVaultPreferences({ daily_template: path });
      setPlanningPath(path);
      useUi.getState().showMessage({
        text: created
          ? t("Created {path} and made it the daily note template.", { path })
          : t("{path} was already in the vault: it is kept as it is and is now the daily note template.", { path }),
        tone: "info",
        action: { label: t("Open"), run: () => void useWorkspace.getState().open(path, { newTab: true }) },
      });
    });
  return (
    <SettingRow
      label={t("Planning template")}
      hint={t(
        "A daily note with “Today”, “Notes” and “End of day” sections, which the ready-made workflows Morning plan and End of day fill in. Never overwrites a note.",
      )}
      controlId={`${id}-planning`}
    >
      <Button id={`${id}-planning`} variant="secondary" disabled={actions.disabled || inUse} onClick={() => void use()}>
        {inUse ? t("Planning template in use") : t("Use the planning template")}
      </Button>
    </SettingRow>
  );
}

function FolderColors({ actions }: { actions: FolderActions }) {
  const colors = useVaultPreferences((s) => s.value.folder_colors);
  const entries = useVault((s) => s.entries);
  const [query, setQuery] = useState("");
  const [pendingColor, setPendingColor] = useState<{ path: string; color: string } | null>(null);
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const [searchCollapsed, setSearchCollapsed] = useState<Set<string>>(() => new Set());
  const id = useId();
  const filter = query.trim().toLowerCase();
  const { children, visible } = useMemo(() => {
    const folders = new Set([
      ...entries.filter((entry) => entry.is_dir).map((entry) => entry.path),
      ...Object.keys(colors),
    ]);
    // Keep saved colors reachable even if a folder or its parent is currently missing.
    for (const path of [...folders]) {
      let parent = path;
      while (parent.includes("/")) {
        parent = parent.slice(0, parent.lastIndexOf("/"));
        folders.add(parent);
      }
    }
    const children = new Map<string, string[]>();
    const visible = new Set<string>();
    for (const path of [...folders].sort((a, b) => a.localeCompare(b))) {
      const parent = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
      const siblings = children.get(parent) ?? [];
      siblings.push(path);
      children.set(parent, siblings);
      if (!filter || path.toLowerCase().includes(filter)) {
        visible.add(path);
        let ancestor = path;
        while (ancestor.includes("/")) {
          ancestor = ancestor.slice(0, ancestor.lastIndexOf("/"));
          visible.add(ancestor);
        }
      }
    }
    return { children, visible };
  }, [entries, colors, filter]);
  const toggle = (path: string) => {
    const update = (previous: Set<string>) => {
      const next = new Set(previous);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    };
    if (filter) setSearchCollapsed(update);
    else setExpanded(update);
  };
  const edit = async (path: string, color: string) => {
    if (actions.disabled) return;
    const opener = document.activeElement as HTMLElement | null;
    setPendingColor({ path, color });
    await actions.run(async () => {
      const next = { ...useVaultPreferences.getState().value.folder_colors };
      if (color) next[path] = color;
      else delete next[path];
      await saveVaultPreferences({ folder_colors: next });
    });
    setPendingColor(null);
    if (actions.current() && opener) actions.restoreFocus(opener);
  };
  const renderFolders = (parent: string, depth: number): ReactNode =>
    (children.get(parent) ?? [])
      .filter((path) => visible.has(path))
      .map((path) => {
        const hasChildren = children.get(path)?.some((child) => visible.has(child)) ?? false;
        const open = filter ? !searchCollapsed.has(path) : expanded.has(path);
        const childId = `${id}-${encodeURIComponent(path)}`;
        const label = (
          <>
            <span className="vault-color-chevron" aria-hidden="true">
              {hasChildren && (open ? <ChevronDown /> : <ChevronRight />)}
            </span>
            <Folder aria-hidden="true" />
            <span>{path.split("/").pop()}</span>
          </>
        );
        return (
          <li key={path}>
            <div className="vault-color-row">
              <div
                className="vault-color-name"
                data-user-content
                style={{ paddingInlineStart: Math.min(depth, 5) * 16 }}
              >
                {hasChildren ? (
                  <Button
                    className="vault-color-toggle"
                    title={path}
                    aria-label={open ? t("Collapse {path}", { path }) : t("Expand {path}", { path })}
                    aria-expanded={open}
                    aria-controls={childId}
                    onClick={() => toggle(path)}
                  >
                    {label}
                  </Button>
                ) : (
                  <span className="vault-color-leaf" title={path}>
                    {label}
                  </span>
                )}
              </div>
              <ColorPicker
                label={t("Color for {path}", { path })}
                value={pendingColor?.path === path ? pendingColor.color : (colors[path] ?? "")}
                options={FOLDER_COLOR_OPTIONS}
                disabled={actions.disabled}
                aria-describedby={actions.error ? actions.errorId : undefined}
                onChange={(color) => void edit(path, color)}
              />
            </div>
            {hasChildren && (
              <ul id={childId} hidden={!open}>
                {open && renderFolders(path, depth + 1)}
              </ul>
            )}
          </li>
        );
      });
  return (
    <SettingsGroup
      title={t("Folder colors")}
      description={t("Vault-specific · Choose a color for each folder in the file tree.")}
    >
      <TextField
        label={t("Filter folders")}
        value={query}
        onChange={(event) => {
          setQuery(event.target.value);
          setSearchCollapsed(new Set());
        }}
        placeholder={t("Find a folder…")}
      />
      <div className="vault-color-list">
        <ul aria-label={t("Folder colors hierarchy")}>{renderFolders("", 0)}</ul>
        {!children.size && <p className="mds-hint">{t("Create a folder to assign it a color.")}</p>}
        {!!children.size && !visible.size && <p className="mds-hint">{t("No matching folders.")}</p>}
      </div>
    </SettingsGroup>
  );
}

function VaultFolderContents({ root }: { root: string | null }) {
  const vault = useVault((s) => s.vault);
  const preferences = useVaultPreferences((s) => s.value);
  const actions = useFolderActions(root);
  const id = useId();
  const hiddenId = useId();
  return (
    <>
      {vault && (
        <div className="vault-settings-identity" data-user-content>
          <SettingRow label={vault.name} hint={vault.root}>
            <Button
              variant="secondary"
              disabled={actions.busy}
              onClick={() => void revealInFinder("").catch(actions.report)}
            >
              {t("Reveal in Finder")}
            </Button>
          </SettingRow>
        </div>
      )}
      <SettingRow
        label={t("Another vault")}
        hint={t(
          "Any folder works, including an existing Obsidian vault. Recent vaults are in the menu under the vault name.",
        )}
      >
        <Button
          variant="secondary"
          disabled={actions.busy}
          onClick={() => void openVaultFolder().catch(actions.report)}
        >
          {t("Open folder…")}
        </Button>
        <Button variant="secondary" disabled={actions.busy} onClick={() => void createVault().catch(actions.report)}>
          {t("Create new…")}
        </Button>
      </SettingRow>
      <p className="mds-hint vault-settings-note">
        {t("Mosaic keeps its search index and bookmarks outside the vault.")}
      </p>
      <p className="mds-hint vault-settings-note">
        {t(
          "Vault-specific · {vault}. Changing defaults never moves, deletes, or rewrites existing files. Folder creation is always explicit.",
          { vault: vault?.name ?? t("Open a vault first") },
        )}
      </p>
      {actions.error && (
        <div id={actions.errorId} className="vault-setting-notice">
          <Notice tone="error">
            {actions.error}
            {actions.loadError && (
              <Button
                variant="secondary"
                disabled={actions.busy || !actions.ready}
                onClick={async (event) => {
                  const opener = event.currentTarget;
                  const accepted = await useUi.getState().ask({
                    title: t("Repair vault preferences?"),
                    body: t(
                      "Reset known vault preferences to defaults. Unknown fields, all files, permissions and template assignments are preserved. Newer-version settings cannot be downgraded.",
                    ),
                    confirmLabel: t("Reset known preferences"),
                  });
                  if (accepted)
                    await actions.run(async () => {
                      await saveVaultPreferences({ ...DEFAULT_VAULT_PREFS, legacy_migrated: true });
                      if (actions.current()) {
                        useVaultPreferences.setState({ error: null });
                        await api.mirrorAgents();
                      }
                    }, true);
                  actions.restoreFocus(opener);
                }}
              >
                {t("Repair…")}
              </Button>
            )}
          </Notice>
        </div>
      )}
      {actions.busy && (
        <p className="mds-hint vault-settings-note" role="status">
          {t("Updating vault settings…")}
        </p>
      )}
      <SettingsGroup title={t("Agents")} description={t("Vault-specific · Agent discovery")}>
        <FolderField
          actions={actions}
          name="agents_folder"
          label={t("Agents folder")}
          hint={t(
            "Agent discovery and new workflows use this folder. Existing agents remain in their old folder; generated .claude/skills is separate.",
          )}
        />
      </SettingsGroup>
      <SettingsGroup
        title={t("Daily notes")}
        description={t(
          "Vault-specific · Optional dated notes for journaling and reflection. Planning stays in Board and Calendar.",
        )}
      >
        <SettingRow
          label={t("Enable daily notes")}
          hint={t(
            "Show daily-note shortcuts and creation options. Existing notes remain accessible in Files and Search.",
          )}
          controlId={`${id}-daily`}
        >
          <Switch
            id={`${id}-daily`}
            label={t("Enable daily notes")}
            checked={preferences.daily_notes_enabled}
            disabled={actions.disabled}
            onCheckedChange={(checked) => void actions.save({ daily_notes_enabled: checked })}
          />
        </SettingRow>
        {preferences.daily_notes_enabled && (
          <>
            <FolderField
              actions={actions}
              name="daily_folder"
              label={t("Daily notes folder")}
              hint={t("New daily notes go here. Older daily notes remain discoverable.")}
            />
            <FolderField
              actions={actions}
              name="daily_template"
              label={t("Daily note template")}
              note
              hint={t(
                "New daily notes fill {{date}}, {{title}}, {{weekday}} and {{time}}. Date and title remain ISO dates.",
              )}
            />
            <PlanningTemplateRow actions={actions} current={preferences.daily_template} />
            <SettingRow
              label={t("Daily file name")}
              hint={t("Applies to new notes. Existing files keep their names.")}
              controlId={`${id}-format`}
            >
              <select
                id={`${id}-format`}
                className="mds-input"
                value={preferences.daily_format}
                disabled={actions.disabled}
                onChange={(event) =>
                  void actions.save({ daily_format: event.target.value as VaultPreferences["daily_format"] })
                }
              >
                {["YYYY-MM-DD", "DD-MM-YYYY", "YYYYMMDD"].map((format) => (
                  <option key={format}>{format}</option>
                ))}
              </select>
              <IconButton
                label={t("Reset Daily file name")}
                disabled={actions.disabled}
                onClick={() => void actions.save({ daily_format: DEFAULT_VAULT_PREFS.daily_format })}
              >
                <RotateCcw aria-hidden="true" />
              </IconButton>
            </SettingRow>
            <p className="mds-hint">
              {tx(
                "Preview: <code>{dailyPath}</code>",
                { code: (text) => <code>{text}</code> },
                { dailyPath: dailyPath(preferences.daily_folder, new Date(2026, 9, 8), preferences.daily_format) },
              )}
            </p>
          </>
        )}
      </SettingsGroup>
      <SettingsGroup title={t("New notes")} description={t("Vault-specific · Default destination")}>
        <FolderField
          actions={actions}
          name="new_note_location"
          label={t("New notes go in")}
          options={["current", "root", "folder"]}
          hint={t("Explicit tree and New note dialog destinations take precedence.")}
        />
        {preferences.new_note_location === "folder" && (
          <FolderField actions={actions} name="new_note_folder" label={t("New notes folder")} />
        )}
      </SettingsGroup>
      <SettingsGroup title={t("Attachments")} description={t("Vault-specific · Destination and visibility")}>
        <FolderField
          actions={actions}
          name="attachment_location"
          label={t("New attachments go in")}
          options={["next-to-note", "folder"]}
          hint={t("Pasted or inserted attachments only; existing files and tree imports are unchanged.")}
        />
        {preferences.attachment_location === "folder" && (
          <FolderField actions={actions} name="attachment_folder" label={t("Attachments folder")} />
        )}
        <SettingRow
          label={t("Show attachments in file tree")}
          hint={t("Images and PDFs stay in the vault and remain available from Note details when hidden.")}
          controlId={id}
          hintId={`${id}-hint`}
        >
          <Switch
            id={id}
            label={t("Show attachments in file tree")}
            aria-describedby={`${id}-hint${actions.error ? ` ${actions.errorId}` : ""}`}
            checked={preferences.show_attachments_in_tree}
            disabled={actions.disabled}
            onCheckedChange={(checked) => void actions.save({ show_attachments_in_tree: checked })}
          />
          <IconButton
            label={t("Reset Show attachments in file tree")}
            disabled={actions.disabled}
            onClick={() =>
              void actions.save({ show_attachments_in_tree: DEFAULT_VAULT_PREFS.show_attachments_in_tree })
            }
          >
            <RotateCcw aria-hidden="true" />
          </IconButton>
        </SettingRow>
      </SettingsGroup>
      <SettingsGroup title={t("Hidden files")} description={t("Vault-specific · File tree visibility")}>
        <SettingRow
          label={t("Show hidden files and folders")}
          hint={t(
            "Shows names starting with a dot, such as .claude, view-only. .git and Mosaic's own .mosaic stay hidden; agents never see hidden files.",
          )}
          controlId={hiddenId}
          hintId={`${hiddenId}-hint`}
        >
          <Switch
            id={hiddenId}
            label={t("Show hidden files and folders")}
            aria-describedby={`${hiddenId}-hint${actions.error ? ` ${actions.errorId}` : ""}`}
            checked={!!preferences.show_hidden_files}
            disabled={actions.disabled}
            onCheckedChange={(checked) => void actions.save({ show_hidden_files: checked })}
          />
          <IconButton
            label={t("Reset Show hidden files and folders")}
            disabled={actions.disabled}
            onClick={() => void actions.save({ show_hidden_files: DEFAULT_VAULT_PREFS.show_hidden_files })}
          >
            <RotateCcw aria-hidden="true" />
          </IconButton>
        </SettingRow>
      </SettingsGroup>
      <FolderColors actions={actions} />
      <BackupSettings vaultName={vault?.name ?? "Vault"} disabled={!root} />
      <Button
        variant="secondary"
        className="vault-section-reset"
        disabled={actions.disabled}
        onClick={async (event) => {
          const opener = event.currentTarget;
          const accepted = await useUi.getState().ask({
            title: t("Reset vault folders?"),
            body: t(
              "Resets creation and discovery defaults for {value}. Existing files, template assignments, permissions and history are kept.",
              { value: vault?.name },
            ),
            confirmLabel: t("Reset section"),
          });
          if (accepted)
            await actions.save(Object.fromEntries(FOLDER_KEYS.map((key) => [key, DEFAULT_VAULT_PREFS[key]])));
          actions.restoreFocus(opener);
        }}
      >
        {t("Reset vault folders…")}
      </Button>
    </>
  );
}

export function VaultFoldersSettings() {
  const root = useVaultPreferences((s) => s.root);
  return (
    <DesignSystemScope className="vault-folders-settings" role="group" aria-label={t("Vault folder preferences")}>
      <VaultFolderContents key={root} root={root} />
    </DesignSystemScope>
  );
}
