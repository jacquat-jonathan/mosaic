import { useEffect, useId, useRef, useState } from "react";
import { sessionGeneration } from "../state/vaultSession";
import { Badge, Button, Notice, Select, TextField } from "../design-system/components";
import { api } from "../ipc/api";
import { errorMessage, type TemplateConfig, type TemplateList } from "../ipc/types";
import { useVault } from "../state/vault";
import { useWorkspace } from "../state/workspace";
import { defaultTemplateConfig } from "../templates";
import { DesignSystemScope } from "./DesignSystemScope";
import "./templatesSettings.css";
import { t, tc } from "../i18n";

export function TemplatesSettings() {
  const root = useVault((s) => s.vault?.root);
  return (
    <DesignSystemScope className="template-settings" role="group" aria-label={t("Template preferences")}>
      {root ? <Editor key={root} root={root} /> : <Notice>{t("Open a vault to configure templates.")}</Notice>}
    </DesignSystemScope>
  );
}
function Editor({ root }: { root: string }) {
  const entries = useVault((s) => s.entries),
    revision = useVault((s) => s.revision);
  const [config, setConfig] = useState<TemplateConfig | null>(null);
  const [list, setList] = useState<TemplateList | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  const [reload, setReload] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [starters, setStarters] = useState<[string, string][] | null>(null);
  const pending = useRef(false);
  const folderRef = useRef<HTMLInputElement>(null);
  const previewRef = useRef<HTMLButtonElement>(null);
  const returnToPreview = useRef(false);
  const [repairing, setRepairing] = useState(false);
  const id = useId();
  const dirty = useRef(false);
  const [changed, setChanged] = useState(false);
  // Changes save on their own, like the rest of Settings: the folder shortly after typing stops (or when
  // the field loses focus), folder defaults at once. A draft that can't be valid yet waits with a hint.
  const latest = useRef<TemplateConfig | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const saving = useRef(false);
  const again = useRef(false);
  const [autosaving, setAutosaving] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  useEffect(() => {
    let active = true;
    void api
      .templateConfig()
      .then((c) => {
        if (active && !dirty.current) {
          // After our own save the field may still read `Notes/` while `Notes` was saved: keep what's typed.
          setConfig((shown) =>
            shown &&
            trimFolder(shown.folder) === c.folder &&
            JSON.stringify(shown.rules) === JSON.stringify(c.rules) &&
            shown.version === c.version
              ? shown
              : c,
          );
          setError(null);
        }
      })
      .catch((e) => {
        if (active) setError(errorMessage(e));
      });
    void api
      .templates()
      .then((l) => {
        if (active) {
          setList(l);
          setListError(null);
        }
      })
      .catch((cause) => {
        if (active) setListError(errorMessage(cause));
      });
    return () => {
      active = false;
    };
  }, [root, revision, reload]);
  useEffect(() => {
    if (!starters && !busy && returnToPreview.current) {
      const target = previewRef.current;
      (target && !target.disabled ? target : folderRef.current)?.focus({ preventScroll: true });
      returnToPreview.current = false;
    }
  }, [starters, busy]);
  const guard = () => useVault.getState().vault?.root === root;
  const persist = async () => {
    clearTimeout(timer.current);
    timer.current = undefined;
    const draft = latest.current;
    if (!draft || !dirty.current || !guard()) return;
    const issue = draftProblem(draft);
    setProblem(issue);
    if (issue) return;
    const clean = { ...draft, folder: trimFolder(draft.folder) };
    if (saving.current) {
      again.current = true;
      return;
    }
    saving.current = true;
    setAutosaving(true);
    setError(null);
    try {
      await api.setTemplateConfig(clean);
      if (!guard()) return;
      if (latest.current === draft) {
        dirty.current = false;
        setChanged(false);
        setMessage(t("Template settings saved for this vault."));
      }
      await useVault.getState().refresh();
    } catch (cause) {
      if (guard()) setError(errorMessage(cause));
    } finally {
      saving.current = false;
      setAutosaving(false);
      if (again.current) {
        again.current = false;
        void persist();
      }
    }
  };
  /** Stages `c`; with a delay (ms) it also saves once the delay passes without another change. */
  const change = (c: TemplateConfig, delay: number | null = 0) => {
    dirty.current = true;
    latest.current = c;
    setChanged(true);
    setConfig(c);
    setMessage(null);
    setProblem(null);
    clearTimeout(timer.current);
    timer.current = delay === null ? undefined : setTimeout(() => void persist(), delay);
  };
  // Leaving Settings with a save still waiting runs it now instead of dropping the change.
  const persistRef = useRef(persist);
  persistRef.current = persist;
  useEffect(
    () => () => {
      if (timer.current) void persistRef.current();
    },
    [],
  );
  const run = async (action: () => Promise<unknown>) => {
    if (pending.current || !guard()) return;
    pending.current = true;
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      await action();
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };
  const folderExists =
    !!config && entries.some((e) => e.is_dir && e.path.toLowerCase() === trimFolder(config.folder).toLowerCase());
  const createFolder = () =>
    config &&
    run(async () => {
      await api.mkdir(trimFolder(config.folder));
      if (guard()) await useVault.getState().refresh();
    });
  const preview = () =>
    run(async () => {
      const next = await api.templateStarters();
      if (guard()) setStarters(next);
    });
  const install = () =>
    config &&
    starters &&
    !changed &&
    run(async () => {
      const generation = sessionGeneration();
      const results: string[] = [];
      if (!folderExists) await api.mkdir(trimFolder(config.folder));
      for (const [name, content] of starters) {
        if (!guard()) return;
        const path = `${trimFolder(config.folder)}/${name}`;
        try {
          await api.create(path, content, generation);
          results.push(t("Added {name}", { name }));
        } catch (cause) {
          if ((cause as { code?: string }).code === "already_exists") results.push(t("Kept existing {name}", { name }));
          else throw cause;
        }
      }
      if (!guard()) return;
      setMessage(results.join(" · "));
      returnToPreview.current = true;
      setStarters(null);
      await useVault.getState().refresh();
    });
  if (!config)
    return error ? (
      <>
        <Notice tone="error">{error}</Notice>
        <div className="template-actions">
          <Button
            variant="secondary"
            onClick={() => {
              setError(null);
              setReload((value) => value + 1);
            }}
          >
            {t("Retry loading template settings")}
          </Button>
          <Button
            onClick={() => {
              setRepairing(true);
              // Staged only: the repaired settings save once you change or confirm them.
              change(defaultTemplateConfig(), null);
            }}
          >
            {t("Repair template settings")}
          </Button>
        </div>
      </>
    ) : (
      <Notice>{t("Loading template settings…")}</Notice>
    );
  const paths = list?.templates.map((template) => template.path) ?? [];
  return (
    <>
      <p className="mds-hint template-settings-note">
        {t("Templates are ordinary Markdown notes. These settings apply to this vault and are shared with AI agents.")}
      </p>
      <TextField
        ref={folderRef}
        id={`${id}-folder`}
        label={t("Templates folder")}
        list={`${id}-folders`}
        hint={t("A folder in this vault. Changes save automatically; choosing a folder doesn't create it.")}
        aria-describedby={
          [error && `${id}-error`, !folderExists && `${id}-missing`].filter(Boolean).join(" ") || undefined
        }
        value={config.folder}
        disabled={busy}
        autoFocus={repairing}
        onChange={(event) => {
          // Slashes at the ends are trimmed when saving, not while typing, so `Notes/Templates` can be typed.
          const folder = event.target.value;
          // Picking a suggestion from the list saves at once; typing, even a folder name that exists on the way
          // to a deeper one, saves when you pause.
          const inputType = (event.nativeEvent as InputEvent).inputType;
          const picked =
            (inputType === undefined || inputType === "insertReplacementText") &&
            entries.some((entry) => entry.is_dir && entry.path === trimFolder(folder));
          change({ ...config, folder }, picked ? 0 : 800);
        }}
        onBlur={() => {
          if (timer.current) void persist();
        }}
      />
      <datalist id={`${id}-folders`}>
        {entries
          .filter((entry) => entry.is_dir)
          .map((entry) => (
            <option key={entry.path} value={entry.path} />
          ))}
      </datalist>
      {!folderExists && (
        <div id={`${id}-missing`}>
          <Notice tone="warning">
            {t("The folder is missing. Selecting a location does not create it.")}{" "}
            <Button variant="secondary" disabled={busy || !config.folder} onClick={() => void createFolder()}>
              {t("Create templates folder")}
            </Button>
          </Notice>
        </div>
      )}
      <section aria-label={t("Folder defaults")}>
        <h3>{t("Folder defaults")}</h3>
        <p className="mds-hint template-settings-note">
          {t("Subfolders inherit the nearest default. Blank stops inheritance. Removing a rule restores inheritance.")}
        </p>
        {config.rules.length === 0 && <p className="mds-hint template-empty">{t("No folder defaults yet.")}</p>}
        {config.rules.map((rule, index) => (
          <fieldset className="template-default-rule" key={index} disabled={busy}>
            <legend>{t("Default {number}", { number: index + 1 })}</legend>
            <Select
              label={t("Destination folder")}
              value={rule.folder}
              aria-describedby={error ? `${id}-error` : undefined}
              onChange={(event) =>
                change({
                  ...config,
                  rules: config.rules.map((current, position) =>
                    position === index ? { ...current, folder: event.target.value } : current,
                  ),
                })
              }
            >
              <option value="">{t("Vault root")}</option>
              {entries
                .filter((entry) => entry.is_dir)
                .map((entry) => (
                  <option key={entry.path} value={entry.path}>
                    {entry.path}
                  </option>
                ))}
              {rule.folder && !entries.some((entry) => entry.is_dir && entry.path === rule.folder) && (
                <option value={rule.folder}>{t("{folder} (missing)", { folder: rule.folder })}</option>
              )}
            </Select>
            <Select
              label={t("Default template")}
              value={rule.template ?? ""}
              aria-describedby={error ? `${id}-error` : undefined}
              onChange={(event) =>
                change({
                  ...config,
                  rules: config.rules.map((current, position) =>
                    position === index ? { ...current, template: event.target.value || null } : current,
                  ),
                })
              }
            >
              <option value="">{tc("blank note template", "Blank")}</option>
              {paths.map((path) => (
                <option key={path} value={path}>
                  {path}
                </option>
              ))}
              {rule.template && !paths.includes(rule.template) && (
                <option value={rule.template}>
                  {t("{template} (missing or outside Templates folder)", { template: rule.template })}
                </option>
              )}
            </Select>
            <Button
              aria-label={
                rule.folder
                  ? t("Remove default for {folder}", { folder: rule.folder })
                  : t("Remove default for Vault root")
              }
              onClick={() => change({ ...config, rules: config.rules.filter((_, position) => position !== index) })}
            >
              {t("Remove")}
            </Button>
          </fieldset>
        ))}
        <div className="template-actions">
          <Button
            disabled={busy}
            onClick={() => change({ ...config, rules: [...config.rules, { folder: "", template: null }] })}
          >
            {t("Add folder default")}
          </Button>
        </div>
      </section>
      <div className="template-save-state" aria-live="polite">
        {autosaving ? (
          <span className="mds-hint" role="status">
            {t("Saving…")}
          </span>
        ) : problem ? (
          <span className="mds-hint">{t("Not saved yet: {problem}", { problem })}</span>
        ) : changed && !timer.current ? (
          <>
            <Badge>{t("Unsaved changes")}</Badge>
            <Button variant="secondary" disabled={busy} onClick={() => void persist()}>
              {t("Save template settings")}
            </Button>
          </>
        ) : null}
      </div>
      {busy && (
        <p className="mds-hint template-settings-note" role="status">
          {t("Updating template settings…")}
        </p>
      )}
      {error && (
        <div id={`${id}-error`}>
          <Notice tone="error">{error}</Notice>
        </div>
      )}
      {message && (
        <p className="mds-hint template-saved" role="status">
          {message}
        </p>
      )}
      <section aria-label={t("Available templates")}>
        <h3>{t("Available templates")}</h3>
        {listError ? (
          <Notice tone="error">
            {listError}{" "}
            <Button variant="secondary" disabled={busy} onClick={() => setReload((value) => value + 1)}>
              {t("Refresh templates")}
            </Button>
          </Notice>
        ) : !list ? (
          <p className="mds-hint template-empty" role="status">
            {t("Loading available templates…")}
          </p>
        ) : paths.length ? (
          paths.map((path) => (
            <Button
              className="template-source-link"
              key={path}
              onClick={() => {
                if (guard())
                  void useWorkspace
                    .getState()
                    .open(path, { newTab: true })
                    .catch((cause) => setError(errorMessage(cause)));
              }}
            >
              {path}
            </Button>
          ))
        ) : (
          <p className="mds-hint template-empty">{t("No saved Markdown templates in this folder yet.")}</p>
        )}
        <Button ref={previewRef} variant="secondary" disabled={busy || changed} onClick={() => void preview()}>
          {t("Preview starter templates")}
        </Button>
        {changed && (
          <p className="mds-hint template-settings-note">{t("Save your settings before adding starter templates.")}</p>
        )}
      </section>
      {starters && (
        <section className="template-starter-section" aria-label={t("Starter template previews")}>
          <h3>{t("Starter templates")}</h3>
          <p className="mds-hint template-settings-note">
            {t("These become editable notes. Existing filenames will be kept.")}
          </p>
          {starters.map(([name, content]) => (
            <details key={name}>
              <summary>{name}</summary>
              <pre className="template-starter-preview">{content}</pre>
            </details>
          ))}
          <div className="template-actions">
            <Button
              disabled={busy}
              onClick={() => {
                returnToPreview.current = true;
                setStarters(null);
              }}
            >
              {t("Cancel")}
            </Button>
            <Button variant="secondary" disabled={busy || changed} onClick={() => void install()}>
              {t("Add starter templates")}
            </Button>
          </div>
        </section>
      )}
    </>
  );
}

/** Why a draft can't be saved yet, in words for the hint, or null. The backend checks the rest. */
const trimFolder = (folder: string) => folder.trim().replace(/^\/+|\/+$/g, "");

export function draftProblem(config: TemplateConfig): string | null {
  if (!trimFolder(config.folder)) return tc("templates problem", "choose a Templates folder.");
  if (config.folder.split("/").includes(".."))
    return tc("templates problem", "the Templates folder must be inside the vault.");
  const folders = config.rules.map((rule) => rule.folder.toLowerCase());
  if (new Set(folders).size !== folders.length)
    return tc("templates problem", "choose a different destination folder for each default.");
  return null;
}
