import { useEffect, useId, useRef, useState } from "react";
import { sessionGeneration } from "../state/vaultSession";
import { isMap, isScalar, parseDocument, type Document, type Scalar, type YAMLMap } from "yaml";
import { Button, Notice, Select, SettingRow, Switch, TextArea, TextField } from "../design-system/components";
import { api } from "../ipc/api";
import { errorMessage, isCoreError, type Agent, type SubjectKind } from "../ipc/types";
import { useAttention } from "../state/attention";
import { useUi } from "../state/ui";
import { useVault } from "../state/vault";
import { uniquePath } from "../paths";
import { useWorkspace } from "../state/workspace";
import { vaultPrefs } from "../state/vaultPreferences";
import { registerDraft } from "../state/drafts";
import { FolderChoices } from "./FolderChoices";
import {
  agentName,
  canChangePlanner,
  eventFolder,
  isScopeEntry,
  PLANNER_SCOPE,
  RUN_ON_KINDS,
  unknownRunOnMessage,
} from "./workflowPresentation";
import { viewPath } from "./specialTabs";
import { DesignSystemScope } from "./DesignSystemScope";
import { templatePermissions, templateSource, type WorkflowTemplate } from "../workflows/gallery";
import "./workflowEditor.css";
import { msg, msgc, t, tn, tx, tc } from "../i18n";

// Unlike the editor's FRONTMATTER_RE, this also matches fences with nothing between them.
const AGENT_FRONTMATTER_RE = /^---[ \t]*\r?\n(?:([\s\S]*?)\r?\n)?---[ \t]*(?=\r?\n|$)/;

/** The `may-change` list: the allowed folders, then the app-data scopes. */
export function mayChange(folders: string[], scopes: string[]): string[] {
  return [...folders, ...scopes.filter((s) => !folders.includes(s))];
}

const isKind = (value: string): value is SubjectKind => (RUN_ON_KINDS as readonly string[]).includes(value);

/** The question as a double-quoted YAML scalar: Rust only keeps a string, and `0b101` or `yes` must stay one. */
function askNode(doc: Document, ask: string) {
  const node = doc.createNode(ask) as Scalar;
  node.type = "QUOTE_DOUBLE";
  return node;
}

export function workflowContent(
  source: string,
  schedule: string | null,
  events: string[],
  model: string | null,
  folders: string[],
  instructions?: string,
  web = false,
  menu?: { runOn: string[]; ask: string },
  shell = false,
): string {
  const fm = AGENT_FRONTMATTER_RE.exec(source);
  const doc = parseDocument(fm?.[1] ?? "");
  if (doc.errors.length) throw new Error(t("Fix the agent's YAML in its source before using the form."));
  // A manual workflow may have no frontmatter keys yet (nothing, a comment, or `~`/`null`): start a
  // mapping, which `set` and `delete` require. Anything else is not something the form can edit.
  if (!doc.contents || (isScalar(doc.contents) && doc.contents.value === null)) {
    const map = doc.createNode({}) as YAMLMap.Parsed;
    map.flow = false;
    doc.contents = map;
  } else if (!isMap(doc.contents))
    throw new Error(
      t("The agent's frontmatter must be a mapping of keys to values. Fix it in its source before using the form."),
    );
  // Only what changed is written, so a save doesn't reformat what the person didn't touch.
  const same = (key: string, value: unknown) => {
    const now = doc.get(key);
    const plain = now && typeof now === "object" && "toJSON" in now ? (now as { toJSON(): unknown }).toJSON() : now;
    return JSON.stringify(plain) === JSON.stringify(value);
  };
  const put = (key: string, value: unknown) => {
    if (value === null || value === undefined) doc.delete(key);
    else if (!same(key, value)) doc.set(key, value);
  };
  put("schedule", schedule);
  // One event is written as text, more as a list; the same events either way are left as written.
  const sameEvents = same("on", events) || (events.length === 1 && same("on", events[0]));
  if (!sameEvents) put("on", events.length === 1 ? events[0] : events.length ? events : null);
  put("model", model);
  const mayChangeKey = doc.has("may-change") ? "may-change" : doc.has("may_change") ? "may_change" : null;
  if (!(mayChangeKey && same(mayChangeKey, folders)) && (mayChangeKey || folders.length)) {
    doc.delete("may_change");
    doc.set("may-change", folders);
  }
  if (!(web ? same("web", true) : !doc.has("web"))) put("web", web ? true : null);
  // Written as `shell: on`; an `on`, `true` or `yes` already there is left as it is.
  const shellNow = doc.get("shell");
  const shellOn = shellNow === true || ["true", "yes", "on"].includes(String(shellNow).trim().toLowerCase());
  if (shell ? !shellOn : doc.has("shell")) put("shell", shell ? "on" : null);
  if (menu) {
    // Known kinds in a fixed order, then the values Mosaic doesn't know, as they were written.
    const known = RUN_ON_KINDS.filter((kind) => menu.runOn.includes(kind));
    const runOn = [...known, ...menu.runOn.filter((value, i, all) => !isKind(value) && all.indexOf(value) === i)];
    const runOnKey = doc.has("run-on") ? "run-on" : doc.has("run_on") ? "run_on" : null;
    if (!(runOnKey && same(runOnKey, runOn))) {
      doc.delete("run_on");
      put("run-on", runOn.length ? runOn : null);
    }
    const ask = menu.ask.trim();
    if (!ask) doc.delete("ask");
    else if (!same("ask", ask)) doc.set("ask", askNode(doc, ask));
  }
  const eol = fm?.[0].includes("\r\n") ? "\r\n" : "\n";
  const body =
    instructions === undefined
      ? source.slice(fm?.[0].length ?? 0)
      : `\n${instructions.trim()}\n`.replace(/\r?\n/g, eol);
  // No line folding and no padding inside `[…]`, and the line endings the source used.
  // Nothing left to write (a manual workflow with no settings): empty fences, not `{}`.
  const empty = isMap(doc.contents) && !doc.contents.items.length && !doc.commentBefore && !doc.comment;
  const yaml = empty ? "" : doc.toString({ lineWidth: 0, flowCollectionPadding: false });
  const front = `---\n${yaml}---`;
  const kept = fm && yaml === parseDocument(fm[1] ?? "").toString({ lineWidth: 0, flowCollectionPadding: false });
  const head = kept ? fm[0] : eol === "\n" ? front : front.replace(/\n/g, eol);
  return `${head}${instructions === undefined && fm ? body : `${eol}${body}`}`;
}
/** Why a workflow run by new notes can't have the shell. */
export const SHELL_EVENTS_REASON = msgc(
  "why shell commands and note-created triggers don't go together",
  "a new note's content must never steer shell commands.",
);
/** What turning shell commands on allows. */
export const SHELL_WARNING = msg(
  "Shell commands run as you. They can read and change any file on this Mac, outside the vault and in hidden folders too, reach the network and your secrets even with web access off, and change your Claude Code settings. They bypass folder rules, history, review and Undo. Turn this on only for instructions you trust.",
);

/** The form's schedule fields for a `schedule` value. */
function scheduleFields(schedule: string | null | undefined): {
  kind: string;
  time?: string;
  interval?: number;
  custom?: string;
} {
  const parts = /^(daily|weekdays|mon|tue|wed|thu|fri|sat|sun) (\d{2}:\d{2})$/.exec(schedule ?? "");
  const every = /^every (\d+)h$/.exec(schedule ?? "");
  if (parts) return { kind: parts[1], time: parts[2] };
  if (every) return { kind: "every", interval: Number(every[1]) };
  if (schedule) return { kind: "custom", custom: schedule };
  return { kind: "daily" };
}

/**
 * Creates a workflow, or edits `agent`'s. With `template` (a ready-made workflow), a new one starts
 * filled in from it; the person can change every field before saving, which approves it as usual.
 */
export function WorkflowForm({
  agent,
  template,
  onDone,
}: {
  agent?: Agent;
  template?: WorkflowTemplate;
  onDone?: () => void;
}) {
  const agents = useAttention((s) => s.agents);
  const [dirty, setDirty] = useState(false);
  const form = useRef<HTMLFormElement>(null);
  const [choice, setChoice] = useState(agent?.name ?? "");
  const [title, setTitle] = useState("");
  const [instructions, setInstructions] = useState(agent?.instructions ?? "");
  const [source, setSource] = useState<{ path: string; content: string; hash: string } | null>(null);
  const [scheduleEnabled, setScheduleEnabled] = useState(false);
  const [scheduleKind, setScheduleKind] = useState("daily");
  const [time, setTime] = useState("08:00");
  const [interval, setInterval] = useState(2);
  const [custom, setCustom] = useState("");
  const [eventFolders, setEventFolders] = useState<string[]>([]);
  const [eventEnabled, setEventEnabled] = useState(false);
  const [otherEvents, setOtherEvents] = useState<string[]>([]);
  const [model, setModel] = useState("");
  const [review, setReview] = useState(true);
  const [allowed, setAllowed] = useState<string[]>([]);
  // App-data scopes in `may-change` (`planner:`), kept apart from the folder picker.
  const [scopes, setScopes] = useState<string[]>([]);
  const [web, setWeb] = useState(false);
  const [shell, setShell] = useState(false);
  const [runOn, setRunOn] = useState<SubjectKind[]>([]);
  // `run-on` values Mosaic doesn't know: shown as a warning and written back as they were.
  const [unknownRunOn, setUnknownRunOn] = useState<string[]>([]);
  const [ask, setAsk] = useState("");
  const [menuTouched, setMenuTouched] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [invalidField, setInvalidField] = useState<string | null>(null);
  // The agent's source changed since the form read it: the save can go on with it reloaded.
  const [stale, setStale] = useState(false);
  const id = useId();
  const saveLock = useRef(false);
  const chosen = agents.find((a) => a.name === choice);
  const root = useVault((s) => s.vault?.root);
  const [initialRoot] = useState(root);
  // Changes go to the activation the form was opened in, even if the same vault is reopened.
  const [initialGeneration] = useState(sessionGeneration);
  // The tab this form is in, when it creates a workflow.
  const [newTab] = useState(() => viewPath("new-workflow", template?.id));
  const [draftPath] = useState(() => (agent ? viewPath("workflow", agent.name) : newTab));
  const unregister = useRef<(() => void) | null>(null);
  const discard = async (opener = document.activeElement as HTMLElement | null) => {
    if (saveLock.current) return false;
    if (!dirty) return true;
    const ok = await useUi.getState().ask({
      title: t("Discard workflow changes?"),
      body: t("Your draft has not been saved. The agent source is unchanged."),
      confirmLabel: t("Discard changes"),
      danger: true,
    });
    if (opener?.isConnected) opener.focus({ preventScroll: true });
    if (ok) {
      setDirty(false);
      unregister.current?.();
    }
    return ok;
  };
  // biome-ignore lint/correctness/useExhaustiveDependencies: `discard` is recreated with `dirty`, which is listed
  useEffect(() => {
    if (!dirty) return;
    unregister.current = registerDraft(draftPath, discard);
    const beforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", beforeUnload);
    return () => {
      unregister.current?.();
      window.removeEventListener("beforeunload", beforeUnload);
    };
  }, [dirty, draftPath]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: the form is reset only when another agent is chosen
  useEffect(() => {
    let live = true;
    setSource(null);
    setError(null);
    if (!chosen) {
      // A new workflow: empty, or as the ready-made one it starts from.
      const permissions = template && templatePermissions(template, vaultPrefs().daily_folder);
      const events = (template?.on ?? []).map((raw) => [raw, eventFolder(raw)] as const);
      const fields = scheduleFields(template?.schedule);
      setTitle((current) => current || template?.title || "");
      setInstructions(template?.instructions ?? "");
      setScheduleEnabled(!!template?.schedule);
      setScheduleKind(fields.kind);
      if (fields.time) setTime(fields.time);
      if (fields.interval) setInterval(fields.interval);
      if (fields.custom) setCustom(fields.custom);
      setEventEnabled(events.some(([, folder]) => folder !== null));
      setEventFolders(events.map(([, folder]) => folder).filter((f): f is string => f !== null));
      setOtherEvents(events.filter(([, folder]) => folder === null).map(([raw]) => raw));
      setModel(template?.model ?? "");
      setAllowed(permissions?.folders ?? []);
      setScopes(permissions?.scopes ?? []);
      setReview(permissions?.review ?? true);
      setWeb(!!template?.web);
      // Never carried over as on: a template saved from a workflow that ran shell commands says so
      // with `needsShell`, and the person switches them on again.
      setShell(false);
      setRunOn(template?.runOn ?? []);
      setUnknownRunOn([]);
      setAsk(template?.ask ?? "");
      // A template's menu settings are written like ones the person chose.
      setMenuTouched(!!template);
      return;
    }
    setInstructions(chosen.instructions);
    const folders = chosen.may_change.filter((entry) => !isScopeEntry(entry));
    setAllowed(folders);
    setScopes(chosen.may_change.filter(isScopeEntry));
    setReview(!folders.length);
    setModel(chosen.model ?? "");
    setWeb(chosen.web);
    setShell(chosen.shell ?? false);
    setRunOn(chosen.run_on);
    setUnknownRunOn(chosen.run_on_unknown);
    setAsk(chosen.ask ?? "");
    setMenuTouched(false);
    const parsedEvents = (chosen.on ?? []).map((raw) => [raw, eventFolder(raw)] as const);
    setEventFolders(parsedEvents.map(([, folder]) => folder).filter((f): f is string => f !== null));
    setEventEnabled(parsedEvents.some(([, folder]) => folder !== null));
    setOtherEvents(parsedEvents.filter(([, folder]) => folder === null).map(([raw]) => raw));
    const fields = scheduleFields(chosen.schedule);
    setScheduleEnabled(!!chosen.schedule);
    setScheduleKind(fields.kind);
    if (fields.time) setTime(fields.time);
    if (fields.interval) setInterval(fields.interval);
    if (fields.custom) setCustom(fields.custom);
    void api.read(chosen.path).then(
      (f) => {
        if (live) setSource({ path: chosen.path, content: f.content ?? "", hash: f.hash });
      },
      (e) => live && setError(errorMessage(e)),
    );
    return () => {
      live = false;
    };
  }, [chosen?.path]);
  useEffect(() => {
    if (error && invalidField) form.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
  }, [error, invalidField]);
  const invalid = (field: string, message: string): never => {
    setInvalidField(field);
    throw new Error(message);
  };
  const save = async () => {
    if (saveLock.current) return;
    saveLock.current = true;
    setSaving(true);
    setError(null);
    setInvalidField(null);
    setStale(false);
    try {
      if (useVault.getState().vault?.root !== initialRoot)
        throw new Error(t("The vault changed. Reopen the workflow form."));
      if (!instructions.trim()) invalid("instructions", t("Describe what the agent should do."));
      if (!review && !allowed.length) invalid("allowed", t("Choose at least one folder, or review every change."));
      const schedule = !scheduleEnabled
        ? null
        : scheduleKind === "custom"
          ? custom
          : scheduleKind === "every"
            ? `every ${interval}h`
            : `${scheduleKind} ${time}`;
      if (scheduleEnabled && !schedule?.trim()) invalid("schedule", t("Choose a schedule or disable scheduled runs."));
      if (
        scheduleEnabled &&
        scheduleKind !== "custom" &&
        scheduleKind !== "every" &&
        !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)
      )
        invalid("time", t("Choose a valid time."));
      if (
        scheduleEnabled &&
        scheduleKind === "every" &&
        (!Number.isInteger(interval) || interval < 1 || interval > 8760)
      )
        invalid("interval", t("Choose an interval between 1 and 8760 hours."));
      if (eventEnabled && !eventFolders.length)
        invalid("events", t("Choose at least one event folder, including Vault root if needed."));
      const events = [
        ...otherEvents,
        ...(eventEnabled ? eventFolders : []).map((folder) => `created in ${folder ? `${folder}/` : "/"}`),
      ];
      if (shell && events.length)
        invalid(
          "shell",
          t("Turn off shell commands or note-created triggers: {reason}", { reason: t(SHELL_EVENTS_REASON) }),
        );
      // Left alone unless the person touched this section, so a hand-written `run-on` or `ask` is kept as it is.
      const menu = menuTouched ? { runOn: [...runOn, ...unknownRunOn], ask } : undefined;
      let path: string;
      if (chosen) {
        if (!source || source.path !== chosen.path) throw new Error(t("Wait for the agent to load."));
        const buffer = useWorkspace.getState().buffers[chosen.path];
        if (buffer?.dirty || buffer?.conflict)
          throw new Error(t("Save the open agent source and resolve conflicts before editing its workflow."));
        const written = await api.write(
          chosen.path,
          workflowContent(
            source.content,
            schedule,
            events,
            model || null,
            mayChange(review ? [] : allowed, scopes),
            instructions === chosen.instructions ? undefined : instructions,
            web,
            menu,
            shell,
          ),
          source.hash,
        );
        if (useVault.getState().vault?.root !== initialRoot) return;
        // Saved by the person in this form: it may run on its own as it is now.
        await api.tesseraApprove([{ path: written.path, hash: written.hash }]);
        path = chosen.path;
        await useWorkspace.getState().externalChange(path);
      } else {
        const name = title.trim();
        if (!name || /[\\/:*?"<>|]/.test(name)) invalid("title", t("Enter a title without file path characters."));
        // The workflow's name comes from its title; two with the same name would hide one of them.
        const slug = agentName(name);
        if (!slug) invalid("title", t("Use at least one letter or number in the title."));
        const taken = useAttention.getState().agents.find((a) => a.name === slug);
        if (taken)
          invalid(
            "title",
            t("“{title}” already has the name {slug}. Choose another title.", { title: taken.title, slug }),
          );
        path = uniquePath(
          new Set(useVault.getState().entries.map((e) => e.path.toLowerCase())),
          vaultPrefs().agents_folder,
          name,
          "md",
        );
        const created = await api.create(
          path,
          workflowContent(
            template ? templateSource(template) : "",
            schedule,
            events,
            model || null,
            mayChange(review ? [] : allowed, scopes),
            instructions,
            web,
            menu,
            shell,
          ),
          initialGeneration,
        );
        if (useVault.getState().vault?.root !== initialRoot) return;
        await api.tesseraApprove([{ path: created.path, hash: created.hash }]);
      }
      if (useVault.getState().vault?.root !== initialRoot) return;
      await api.mirrorAgents(initialGeneration);
      if (useVault.getState().vault?.root !== initialRoot) return;
      await useVault.getState().refresh();
      if (useVault.getState().vault?.root !== initialRoot) return;
      await useAttention.getState().refresh();
      if (useVault.getState().vault?.root !== initialRoot) return;
      const result = useAttention.getState().agents.find((a) => a.path === path);
      unregister.current?.();
      setDirty(false);
      // Saved, but not listed: say so rather than close as if it worked. The form closes anyway, so
      // saving again can't make a second file.
      if (!result)
        useUi.getState().showMessage({
          text: t(
            "Saved as {path}, but Mosaic doesn't list it as a workflow: another agent already uses its name. Open the file to give it another name.",
            { path },
          ),
          tone: "error",
        });
      else useUi.getState().openView("workflow", result.name);
      if (onDone) onDone();
      else {
        const ws = useWorkspace.getState();
        for (const p of ws.panes) if (p.tabs.includes(newTab)) ws.closeTab(p.id, newTab);
      }
    } catch (e) {
      if (isCoreError(e) && e.code === "conflict" && chosen) {
        setStale(true);
        setError(t("The agent's source changed since this form opened, so nothing was saved."));
      } else setError(errorMessage(e));
    } finally {
      setSaving(false);
      saveLock.current = false;
    }
  };
  /** Reads the agent's source again and keeps the form as it is: the next save applies it to that. */
  const reload = async () => {
    if (!chosen) return;
    try {
      const f = await api.read(chosen.path);
      if (useVault.getState().vault?.root !== initialRoot) return;
      setSource({ path: chosen.path, content: f.content ?? "", hash: f.hash });
      setStale(false);
      setError(null);
    } catch (e) {
      setError(errorMessage(e));
    }
  };
  const cancel = async (opener: HTMLElement) => {
    if (await discard(opener)) {
      if (onDone) onDone();
      else useUi.getState().openView("workflows");
    }
  };
  const fieldError = (field: string) => (invalidField === field ? (error ?? undefined) : undefined);
  const problem = root !== initialRoot ? t("The vault changed. Reopen this form before saving.") : error;
  const hasEvents = eventEnabled || otherEvents.length > 0;
  const toggle = (setter: (checked: boolean) => void) => (checked: boolean) => {
    setter(checked);
    setDirty(true);
  };
  return (
    <DesignSystemScope className="workspace-page workflow-editor" role="group" aria-label={t("Workflow editor")}>
      <header>
        <p className="mds-hint">{agent ? t("WORKFLOW · EDIT") : t("WORKFLOW · NEW")}</p>
        <h1>{agent ? t("Edit workflow") : t("Create workflow")}</h1>
        <p>{t("Describe the work, choose when it runs, and keep control of every change.")}</p>
        {template && !choice && (
          <Notice>
            {tx(
              "Starts from the ready-made workflow <strong>{title}</strong>. Change anything before you save it.",
              { strong: (text) => <strong>{text}</strong> },
              { title: template.title },
            )}
          </Notice>
        )}
        {template?.needsShell && !choice && !shell && (
          <div id={`${id}-needs-shell`}>
            <Notice tone="warning">{t(template.needsShell)}</Notice>
          </div>
        )}
      </header>
      <form
        ref={form}
        className="workflow-form"
        noValidate
        aria-label={agent ? t("Edit workflow") : t("Create workflow")}
        aria-describedby={problem ? `${id}-error` : undefined}
        onChange={() => setDirty(true)}
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <fieldset className="workflow-form-fields" disabled={saving}>
          <legend className="workflow-form-legend">{t("Workflow configuration")}</legend>
          <section className="workflow-section">
            <h2>{t("The work")}</h2>
            {!agent && (
              <Select
                label={t("Agent")}
                value={choice}
                onChange={(event) => {
                  const next = event.target.value,
                    opener = event.currentTarget;
                  void discard(opener).then((accepted) => {
                    if (accepted && useVault.getState().vault?.root === initialRoot) {
                      setChoice(next);
                      setDirty(false);
                    }
                  });
                }}
              >
                <option value="">{t("Create a new agent")}</option>
                {agents.map((entry) => (
                  <option key={entry.name} value={entry.name}>
                    {entry.title}
                  </option>
                ))}
              </Select>
            )}
            {!choice ? (
              <TextField
                label={t("Name")}
                required
                value={title}
                onChange={(event) => setTitle(event.target.value)}
                placeholder={t("Weekly review")}
                error={fieldError("title")}
                autoFocus
              />
            ) : (
              <Notice>
                {tx(
                  "Editing <strong>{title}</strong> · <code>{path}</code>. Saving updates this agent source.",
                  { strong: (text) => <strong>{text}</strong>, code: (text) => <code>{text}</code> },
                  { title: chosen?.title ?? "", path: chosen?.path ?? "" },
                )}
              </Notice>
            )}
            <TextArea
              label={t("Instructions")}
              autoFocus={!!agent}
              required
              rows={10}
              value={instructions}
              onChange={(event) => setInstructions(event.target.value)}
              placeholder={t("What should this agent do with your vault files?")}
              error={fieldError("instructions")}
            />
          </section>
          <section className="workflow-section">
            <h2>{t("Run on this")}</h2>
            <fieldset
              className="workflow-run-on"
              aria-describedby={
                runOn.includes("task") && !canChangePlanner({ may_change: scopes }) ? `${id}-run-on-hint` : undefined
              }
            >
              <legend>{t("Show this workflow in the menu of:")}</legend>
              {(
                [
                  ["note", t("Notes")],
                  ["selection", t("Selected text")],
                  ["task", t("Board tasks")],
                ] as const
              ).map(([kind, label]) => (
                <label key={kind} className="workflow-run-on-choice">
                  <input
                    type="checkbox"
                    checked={runOn.includes(kind)}
                    onChange={(event) => {
                      setRunOn((current) =>
                        RUN_ON_KINDS.filter((k) => (k === kind ? event.target.checked : current.includes(k))),
                      );
                      setMenuTouched(true);
                    }}
                  />
                  <span>{label}</span>
                </label>
              ))}
            </fieldset>
            {runOn.includes("task") && !canChangePlanner({ may_change: scopes }) && (
              <p id={`${id}-run-on-hint`} className="mds-hint">
                {t("This workflow can read the task but not change it.")}
              </p>
            )}
            {!!unknownRunOn.length && <Notice tone="warning">{unknownRunOnMessage(unknownRunOn)}</Notice>}
            <TextField
              label={t("Question to ask first (optional)")}
              value={ask}
              onChange={(event) => {
                setAsk(event.target.value);
                setMenuTouched(true);
              }}
              placeholder={t("Which language?")}
            />
          </section>
          <section className="workflow-section">
            <h2>{t("When to run")}</h2>
            <p className="mds-hint">{t("Run now is always available. Automatic triggers run while Mosaic is open.")}</p>
            <SettingRow label={t("Run on a schedule")} controlId={`${id}-schedule-toggle`}>
              <Switch
                id={`${id}-schedule-toggle`}
                label={t("Run on a schedule")}
                checked={scheduleEnabled}
                onCheckedChange={toggle(setScheduleEnabled)}
              />
            </SettingRow>
            {scheduleEnabled && (
              <>
                <Select
                  label={tc("when a workflow runs, as a field", "Schedule")}
                  value={scheduleKind}
                  aria-invalid={invalidField === "schedule" || undefined}
                  aria-describedby={invalidField === "schedule" ? `${id}-error` : undefined}
                  onChange={(event) => setScheduleKind(event.target.value)}
                >
                  {[
                    ["daily", t("Every day")],
                    ["weekdays", t("Weekdays")],
                    ["mon", t("Mondays")],
                    ["tue", t("Tuesdays")],
                    ["wed", t("Wednesdays")],
                    ["thu", t("Thursdays")],
                    ["fri", t("Fridays")],
                    ["sat", t("Saturdays")],
                    ["sun", t("Sundays")],
                    ["every", t("Every few hours")],
                    ...(custom ? [["custom", t("Existing schedule: {custom}", { custom })]] : []),
                  ].map(([value, label]) => (
                    <option key={value} value={value}>
                      {label}
                    </option>
                  ))}
                </Select>
                {scheduleKind === "every" ? (
                  <TextField
                    label={t("Hours")}
                    type="number"
                    min={1}
                    max={8760}
                    value={interval}
                    onChange={(event) => setInterval(Number(event.target.value))}
                    error={fieldError("interval")}
                  />
                ) : (
                  scheduleKind !== "custom" && (
                    <TextField
                      label={t("Local time")}
                      type="time"
                      value={time}
                      onChange={(event) => setTime(event.target.value)}
                      error={fieldError("time")}
                    />
                  )
                )}
              </>
            )}
            <SettingRow label={t("Run when a Markdown note is created")} controlId={`${id}-event-toggle`}>
              <Switch
                id={`${id}-event-toggle`}
                label={t("Run when a Markdown note is created")}
                checked={eventEnabled}
                onCheckedChange={toggle(setEventEnabled)}
              />
            </SettingRow>
            {eventEnabled && (
              <>
                <FolderChoices
                  label={t("Event folders")}
                  root
                  value={eventFolders}
                  disabled={saving}
                  error={fieldError("events")}
                  onChange={(value) => {
                    setEventFolders(value);
                    setDirty(true);
                  }}
                />
                <p className="mds-hint">{t("Includes Markdown notes in subfolders.")}</p>
              </>
            )}
            {!scheduleEnabled && !eventEnabled && !otherEvents.length && (
              <Notice>{t("Manual only · Run it whenever you need it.")}</Notice>
            )}
          </section>
          <section className="workflow-section">
            <h2>{t("Execution & safety")}</h2>
            <Select label={t("Model")} value={model} onChange={(event) => setModel(event.target.value)}>
              <option value="">{t("Claude Code default")}</option>
              <option value="sonnet">{t("Sonnet")}</option>
              <option value="opus">{t("Opus")}</option>
              <option value="haiku">{t("Haiku")}</option>
              {model && !["sonnet", "opus", "haiku"].includes(model) && <option value={model}>{model}</option>}
            </Select>
            <Select
              label={t("Review behavior")}
              value={review ? "all" : "folders"}
              onChange={(event) => setReview(event.target.value === "all")}
            >
              <option value="all">{t("Review every change — recommended")}</option>
              <option value="folders">{t("Allow changes in selected folders")}</option>
            </Select>
            {!review && (
              <FolderChoices
                label={t("May change without review")}
                value={allowed}
                disabled={saving}
                error={fieldError("allowed")}
                onChange={(value) => {
                  setAllowed(value);
                  setDirty(true);
                }}
              />
            )}
            <p className="mds-hint">
              {t("Outside these folders, changes require review. Stricter vault permissions always apply.")}
            </p>
            <SettingRow
              label={t("Can change Board and calendar")}
              controlId={`${id}-planner-toggle`}
              hintId={`${id}-planner-hint`}
              hint={t(
                "Off by default. Lets the agent create, edit, complete and move planner tasks and calendar items directly. These changes can't be reviewed first; when off, its attempts are refused.",
              )}
            >
              <Switch
                id={`${id}-planner-toggle`}
                label={t("Can change Board and calendar")}
                aria-describedby={`${id}-planner-hint`}
                checked={scopes.includes(PLANNER_SCOPE)}
                onCheckedChange={toggle((on) =>
                  setScopes((current) => [
                    ...current.filter((s) => s !== PLANNER_SCOPE),
                    ...(on ? [PLANNER_SCOPE] : []),
                  ]),
                )}
              />
            </SettingRow>
            <SettingRow
              label={t("Can use the web (search and fetch pages)")}
              controlId={`${id}-web-toggle`}
              hintId={`${id}-web-hint`}
              hint={t(
                "Off by default. A run started by a new note treats that note as untrusted input; web access lets it send what it reads elsewhere.",
              )}
            >
              <Switch
                id={`${id}-web-toggle`}
                label={t("Can use the web (search and fetch pages)")}
                aria-describedby={`${id}-web-hint`}
                checked={web}
                onCheckedChange={toggle(setWeb)}
              />
            </SettingRow>
            <SettingRow
              label={t("Shell commands")}
              controlId={`${id}-shell-toggle`}
              hintId={`${id}-shell-hint`}
              hint={
                hasEvents && !shell
                  ? t("Not available with “Run when a Markdown note is created”: {reason}", {
                      reason: t(SHELL_EVENTS_REASON),
                    })
                  : t(
                      "Off by default. Lets runs use Bash to run commands, for example to start a server. Not available with note-created triggers.",
                    )
              }
            >
              <Switch
                id={`${id}-shell-toggle`}
                label={t("Shell commands")}
                aria-describedby={[
                  `${id}-shell-hint`,
                  ...(shell ? [`${id}-shell-warning`] : []),
                  ...(invalidField === "shell" ? [`${id}-error`] : []),
                ].join(" ")}
                checked={shell}
                disabled={hasEvents && !shell}
                onCheckedChange={toggle(setShell)}
              />
            </SettingRow>
            {shell && (
              <div id={`${id}-shell-warning`}>
                <Notice tone="warning">{t(SHELL_WARNING)}</Notice>
              </div>
            )}
          </section>
          {chosen && (
            <details className="workflow-section">
              <summary>{t("Advanced · agent source")}</summary>
              <p className="mds-hint">
                <code>{chosen.path}</code>
              </p>
              {!!otherEvents.length && (
                <Notice tone="warning">{t("Custom events preserved: {list}", { list: otherEvents.join(", ") })}</Notice>
              )}
              {scheduleKind === "custom" && (
                <p className="mds-hint">{t("Custom schedule preserved: {custom}", { custom })}</p>
              )}
              <Button
                variant="secondary"
                onClick={() => {
                  if (useVault.getState().vault?.root === initialRoot)
                    void useWorkspace
                      .getState()
                      .open(chosen.path, { newTab: true })
                      .catch((cause) => setError(errorMessage(cause)));
                }}
              >
                {t("Edit source")}
              </Button>
            </details>
          )}
        </fieldset>
        {problem && (
          <div id={`${id}-error`}>
            <Notice tone="error">
              {problem}
              {stale && problem === error && (
                <>
                  {" "}
                  <Button variant="secondary" onClick={() => void reload()}>
                    {t("Reload source and keep my changes")}
                  </Button>
                </>
              )}
            </Notice>
          </div>
        )}
        {saving && (
          <p className="mds-hint" role="status">
            {t("Saving workflow…")}
          </p>
        )}
        <footer className="workflow-save">
          <div>
            <strong>
              {scheduleEnabled || eventEnabled || otherEvents.length
                ? t("Automatic triggers configured")
                : t("Manual only")}
            </strong>
            <p className="mds-hint">
              {review
                ? t("Review every change · Saving does not run or unpause this workflow.")
                : tn(
                    allowed.length,
                    "{count} allowed folders · Saving does not run or unpause this workflow.",
                    "{count} allowed folders · Saving does not run or unpause this workflow.",
                  )}
            </p>
          </div>
          <Button disabled={saving} onClick={(event) => void cancel(event.currentTarget)}>
            {t("Cancel")}
          </Button>
          <Button
            type="submit"
            variant="secondary"
            disabled={saving || !root || root !== initialRoot || (!!choice && !source)}
          >
            {saving ? t("Saving…") : agent ? t("Save changes") : t("Create workflow")}
          </Button>
        </footer>
      </form>
    </DesignSystemScope>
  );
}
