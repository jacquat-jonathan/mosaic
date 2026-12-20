import { useCallback, useEffect, useId, useRef, useState } from "react";
import { Check, Copy, Terminal, X } from "lucide-react";
import { Badge, Button, IconButton, Notice, SettingRow, Switch } from "../design-system/components";
import { api } from "../ipc/api";
import {
  errorMessage,
  type AgentRule,
  type AiSetupStatus,
  type CliInfo,
  type DesktopStatus,
  type ProbeResult,
  type SkillStatus,
  type Toolset,
} from "../ipc/types";
import { pathKey } from "../state/runOn";
import { useUi } from "../state/ui";
import { useVault } from "../state/vault";
import { aiSetup, ALL_TOOLSETS, problemText, removeCommand, TOOLSETS, toolsFlag } from "../aiSetup";
import { DesignSystemScope } from "./DesignSystemScope";
import "./connectionsSettings.css";

function CopyBlock({ label, text }: { label: string; text: string }) {
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );
  return (
    <section className="connection-copy" aria-label={label}>
      <div className="connection-copy-head">
        <span>{label}</span>
        <Button
          variant="secondary"
          aria-label={`Copy ${label}`}
          disabled={busy}
          onClick={() => {
            setBusy(true);
            setError(null);
            setCopied(false);
            void Promise.resolve()
              .then(() => navigator.clipboard.writeText(text))
              .then(
                () => {
                  setCopied(true);
                  if (timer.current) clearTimeout(timer.current);
                  timer.current = setTimeout(() => setCopied(false), 1500);
                },
                (cause) => setError(errorMessage(cause)),
              )
              .finally(() => setBusy(false));
          }}
        >
          {copied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />} {copied ? "Copied" : "Copy"}
        </Button>
      </div>
      {/** biome-ignore lint/a11y/noNoninteractiveTabindex: a11y baseline */}
      <pre tabIndex={0}>{text}</pre>
      {copied && (
        <p className="mds-hint connection-note" role="status">
          Copied to clipboard.
        </p>
      )}
      {error && <Notice tone="error">{error}</Notice>}
    </section>
  );
}

/** Sent after the folder rules for AI change here, so notices about them update. */
export const RULES_CHANGED = "mosaic-agent-rules-changed";
/** Rules set here are this Mac's rules for the vault: the banner asking for them goes away. */
export function rulesConfirmed(root: string) {
  const vault = useVault.getState().vault;
  if (vault?.root === root && vault.rules_unconfirmed)
    useVault.setState({ vault: { ...vault, rules_unconfirmed: null } });
}
const RULES = {
  read: () => api.agentRules(),
  write: async (next: AgentRule[]) => {
    const root = useVault.getState().vault?.root;
    await api.setAgentRules(next);
    if (root) rulesConfirmed(root);
    window.dispatchEvent(new Event(RULES_CHANGED));
  },
};
const RUN_MINUTES = {
  read: async () => (await api.tesseraStatus()).max_run_minutes ?? 30,
  write: (next: number) => api.tesseraSetMaxRunMinutes(next),
};
const RUN_MINUTE_CHOICES = [5, 10, 15, 30, 60, 120, 240];
const DEPTH = {
  read: async () => (await api.tesseraStatus()).max_chain_depth,
  write: (next: number) => api.tesseraSetMaxChainDepth(next),
};
function useVaultValue<T>(root: string, source: { read(): Promise<T>; write(next: T): Promise<unknown> }) {
  const [value, setValue] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [unavailable, setUnavailable] = useState(false);
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0);
  const [focusTarget, restoreFocus] = useState<HTMLElement | null>(null);
  const pending = useRef(false);
  const errorId = useId();
  const current = useCallback(() => useVault.getState().vault?.root === root, [root]);
  useEffect(() => {
    let active = true;
    setLoading(true);
    setError(null);
    void source
      .read()
      .then(
        (next) => {
          if (active && current()) {
            setValue(next);
            setUnavailable(false);
          }
        },
        (cause) => {
          if (active && current()) {
            setError(errorMessage(cause));
            setUnavailable(true);
          }
        },
      )
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [current, source, revision]);
  useEffect(() => {
    if (!busy && focusTarget) {
      if (focusTarget.isConnected) focusTarget.focus({ preventScroll: true });
      restoreFocus(null);
    }
  }, [busy, focusTarget]);
  const save = async (next: T, opener?: HTMLElement | null) => {
    if (pending.current || loading || unavailable || !current()) return;
    pending.current = true;
    setBusy(true);
    setError(null);
    if (opener) restoreFocus(opener);
    let written = false;
    try {
      await source.write(next);
      if (!current()) return;
      written = true;
      setValue(next);
      const saved = await source.read();
      if (current()) setValue(saved);
    } catch (cause) {
      if (current()) {
        setError(errorMessage(cause));
        if (written) setUnavailable(true);
      }
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };
  return {
    value,
    error,
    errorId,
    busy,
    loading,
    unavailable,
    disabled: busy || loading || unavailable || !current(),
    save,
    restoreFocus,
    retry: () => setRevision((value) => value + 1),
  };
}

export function ConnectAiSection() {
  const vault = useVault((state) => state.vault);
  return (
    <DesignSystemScope className="connections-settings" role="group" aria-label="Connections and safety">
      {vault ? (
        <ConnectionDetails key={vault.root} root={vault.root} name={vault.name} />
      ) : (
        <Notice>Open a vault to configure connections and agent safety.</Notice>
      )}
    </DesignSystemScope>
  );
}
function ConnectionDetails({ root, name }: { root: string; name: string }) {
  const [info, setInfo] = useState<CliInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0);
  const pending = useRef(false);
  const statusRef = useRef<HTMLDivElement>(null);
  const installRef = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef(false);
  useEffect(() => {
    if (!busy && returnFocus.current) {
      (installRef.current ?? statusRef.current)?.focus({ preventScroll: true });
      returnFocus.current = false;
    }
  }, [busy]);
  useEffect(() => {
    let active = true;
    setLoading(true);
    setError(null);
    void api
      .cliInfo()
      .then(
        (next) => {
          if (active) setInfo(next);
        },
        (cause) => {
          if (active) setError(errorMessage(cause));
        },
      )
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [revision]);
  const install = async () => {
    if (pending.current) return;
    pending.current = true;
    returnFocus.current = true;
    setBusy(true);
    setError(null);
    try {
      setInfo(await api.installCli());
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };
  return (
    <>
      <p className="connection-lede">
        AI tools get the same abilities you have in “{name}” — read, search, create, edit, rename and delete notes and
        canvases — through the <strong>mosaic</strong> MCP server or command line. Everything they change shows up here
        within a second.
      </p>
      <h2>1 · Command-line tool</h2>
      {loading ? (
        <Notice>Checking command-line tool…</Notice>
      ) : info?.path ? (
        <div className="connection-cli-status connection-cli-tool" ref={statusRef} tabIndex={-1}>
          <Terminal aria-hidden="true" />
          {info.installed ? (
            <>
              <Badge>Installed</Badge>
              <span>
                Available as <code>mosaic</code> ({info.link}).
              </span>
            </>
          ) : (
            <>
              <span>
                Link the bundled tool into {info.link} so terminals and agents can run <code>mosaic</code>.
              </span>
              <Button ref={installRef} variant="secondary" disabled={busy} onClick={() => void install()}>
                {busy ? "Installing…" : "Install"}
              </Button>
            </>
          )}
        </div>
      ) : (
        !error && <Notice>This build doesn't include the command-line tool (development mode).</Notice>
      )}
      {error && (
        <Notice tone="error">
          {error}
          {!info && (
            <>
              {" "}
              <Button variant="secondary" onClick={() => setRevision((value) => value + 1)}>
                Retry command-line status
              </Button>
            </>
          )}
        </Notice>
      )}
      <AiClients info={info} loading={loading} name={name} />
      <h2>4 · Folder rules for agents</h2>
      <AgentRules root={root} />
      <h2>5 · Workflow chains</h2>
      <WorkflowChainSettings root={root} />
      <WorkflowTimeLimit root={root} />
    </>
  );
}
/** Which groups of tools the setup below offers Claude. One group always stays on. */
function ToolChoice({ tools, onChange }: { tools: readonly Toolset[]; onChange: (tools: Toolset[]) => void }) {
  const id = useId();
  return (
    <section className="connection-tools" aria-label="Tools Claude gets">
      <p className="mds-hint connection-note">
        Claude loads the description of every tool it is offered into each session, before your first question. Turn off
        the groups you don't use with Claude to leave it more room. The setup below follows your choice: run or save it
        again after changing it.
      </p>
      {TOOLSETS.map((set) => {
        const on = tools.includes(set.id);
        return (
          <SettingRow
            key={set.id}
            label={set.label}
            hint={set.hint}
            controlId={`${id}-${set.id}`}
            hintId={`${id}-${set.id}-hint`}
          >
            <Switch
              id={`${id}-${set.id}`}
              label={set.label}
              aria-describedby={`${id}-${set.id}-hint`}
              checked={on}
              disabled={on && tools.length === 1}
              onCheckedChange={(next) =>
                onChange(ALL_TOOLSETS.filter((other) => (other === set.id ? next : tools.includes(other))))
              }
            />
          </SettingRow>
        );
      })}
    </section>
  );
}

function skillSummary(status: SkillStatus) {
  switch (status.state) {
    case "current":
      return `Installed in ${status.path}.`;
    case "missing":
      return "Not installed.";
    case "outdated":
      return `The copy in ${status.path} is not this version's: an older Mosaic wrote it, or it was edited. Updating replaces it.`;
    case "foreign":
      return `${status.path} holds another skill named mosaic, which Mosaic didn't write and leaves alone. Rename or move it to install Mosaic's.`;
  }
}

/** The `mosaic` skill for Claude Code: installed, updated and removed in the person's skills folder. */
function SkillSetup() {
  const [status, setStatus] = useState<SkillStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let active = true;
    void api.skillStatus().then(
      (next) => {
        if (active) setStatus(next);
      },
      (cause) => {
        if (active) setError(errorMessage(cause));
      },
    );
    return () => {
      active = false;
    };
  }, []);
  const change = async (action: "install" | "remove") => {
    setBusy(true);
    setError(null);
    try {
      setStatus(await (action === "install" ? api.installSkill() : api.removeSkill()));
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="connection-skill" aria-label="Skill for Claude Code">
      <p className="connection-note">
        <strong>Skill for Claude Code</strong> (optional)
      </p>
      <p className="mds-hint connection-note">
        Teaches Claude Code how to work in a vault: the rules that prevent damage, and Mosaic's guide by topic, read
        only when the work needs it. Until Claude uses it, it costs a session one line. It works with the connection
        above, or with the <code>mosaic</code> command alone.
      </p>
      {status && (
        <div className="connection-cli-status connection-skill-status" role="status">
          {status.state === "current" && <Badge>Installed</Badge>}
          <span>{skillSummary(status)}</span>
        </div>
      )}
      {status && status.state !== "foreign" && (
        <div className="connection-actions">
          {status.state !== "current" && (
            <Button variant="secondary" disabled={busy} onClick={() => void change("install")}>
              {busy ? "Saving…" : status.state === "outdated" ? "Update the skill" : "Install the skill"}
            </Button>
          )}{" "}
          {status.state !== "missing" && (
            <Button variant="secondary" disabled={busy} onClick={() => void change("remove")}>
              Remove the skill
            </Button>
          )}
        </div>
      )}
      {error && <Notice tone="error">{error}</Notice>}
      <p className="mds-hint connection-note">
        Installing and updating replace the skill's own files (<code>SKILL.md</code> and <code>reference/</code>), so
        edits you made to them are lost; anything else in the folder is kept. If you installed the <code>mosaic</code>{" "}
        plugin from the marketplace instead, skip this: Claude Code would list the skill twice.
      </p>
    </section>
  );
}

function sameSets(a: readonly Toolset[], b: readonly Toolset[]) {
  return a.length === b.length && a.every((set) => b.includes(set));
}

/** The sets a configured Desktop entry offers; an entry without `--tools` offers them all. */
function desktopTools(status: DesktopStatus): readonly Toolset[] {
  return status.tools.length > 0 ? status.tools : ALL_TOOLSETS;
}

/** Sections 2 and 3: Claude Code and Claude Desktop, with what's registered now and a live check. */
function AiClients({ info, loading, name }: { info: CliInfo | null; loading: boolean; name: string }) {
  const [status, setStatus] = useState<AiSetupStatus | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  const [tools, setTools] = useState<Toolset[]>([...ALL_TOOLSETS]);
  // Once the person has chosen, what Claude Desktop happens to have no longer sets the switches.
  const chosen = useRef(false);
  useEffect(() => {
    let active = true;
    setStatusError(null);
    void api.aiSetupStatus().then(
      (next) => {
        if (!active) return;
        setStatus(next);
        if (!chosen.current && next.desktop?.state.state === "configured") setTools([...desktopTools(next.desktop)]);
      },
      (cause) => {
        if (active) setStatusError(errorMessage(cause));
      },
    );
    return () => {
      active = false;
    };
  }, [revision, info?.path]);
  const { claudeCode, desktop } = aiSetup(info, tools);
  if (loading) return null;
  if (!claudeCode || !desktop) {
    return (
      <>
        <h2>2 · Claude Code and Claude Desktop</h2>
        <Notice tone="warning">
          Setup needs the <code>mosaic</code> command inside the app, which this build doesn't include. Open Mosaic from
          your Applications folder, or follow “Connect AI” in the README with the path to an installed Mosaic.app.
        </Notice>
      </>
    );
  }
  const conflicts = (status?.claude_code ?? []).filter((reg) => reg.problems.length > 0);
  return (
    <>
      <ToolChoice
        tools={tools}
        onChange={(next) => {
          chosen.current = true;
          setTools(next);
        }}
      />
      <h2>2 · Claude Code</h2>
      <p className="mds-hint connection-note">
        Recommended: available in all your projects, private to your user account. It follows the vault selected in
        Mosaic, not the project folder where you start Claude.
      </p>
      <CopyBlock label="Run once in any terminal — all your projects" text={claudeCode} />
      <p className="mds-hint connection-note">
        It replaces an older Mosaic registration for all projects (for example one tied to a vault). Then start a new
        Claude session and check <code>/mcp</code>, or run <code>claude mcp get mosaic</code>. For one project only, run
        it in that project with <code>--scope local</code> instead of <code>--scope user</code>.
      </p>
      {statusError && <Notice tone="error">Couldn't read the current registrations: {statusError}</Notice>}
      {conflicts.length > 0 && (
        <section className="connection-conflicts" aria-label="Other Mosaic registrations in Claude Code">
          <Notice tone="warning">
            Claude Code has {conflicts.length === 1 ? "a Mosaic registration" : "Mosaic registrations"} that can stop it
            from finding this one. A local or project registration wins over the one for all projects.
          </Notice>
          {conflicts.map((reg) => {
            const fix = removeCommand(reg);
            const where = reg.project ? `${reg.scope} registration in ${reg.project}` : "registration for all projects";
            return (
              <div key={`${reg.scope}:${reg.project ?? ""}`} className="connection-conflict">
                <p className="connection-note">
                  <strong>The {where}</strong> runs <code>{[reg.entry.command, ...reg.entry.args].join(" ")}</code>.
                </p>
                <ul className="mds-hint connection-note">
                  {reg.problems.map((problem) => (
                    <li key={problem}>{problemText(problem)}</li>
                  ))}
                </ul>
                {fix ? (
                  <CopyBlock label={`Remove the ${reg.scope} registration`} text={fix} />
                ) : (
                  <p className="mds-hint connection-note">The command above replaces it.</p>
                )}
                {reg.scope === "project" && (
                  <p className="mds-hint connection-note">
                    Project registrations live in that project's shared <code>.mcp.json</code>; check with your team
                    before removing it.
                  </p>
                )}
              </div>
            );
          })}
        </section>
      )}
      <SkillSetup />
      <h2>3 · Claude Desktop</h2>
      <DesktopSetup
        status={status?.desktop ?? null}
        json={desktop}
        tools={tools}
        onChange={(desktopStatus) =>
          setStatus((current) => (current ? { ...current, desktop: desktopStatus } : current))
        }
        onRefresh={() => setRevision((value) => value + 1)}
      />
      <p className="mds-hint connection-note">
        The server always works on the vault open in Mosaic (now “{name}”) and follows when you switch. To tie an agent
        to one vault instead, add <code>--vault "/path/to/vault"</code> before <code>mcp</code>; it then warns the agent
        when Mosaic shows another vault. Switching vaults changes the target of every connected unpinned Mosaic session,
        including sessions already running in other projects. When the app is closed, the server uses the last selected
        vault.
      </p>
      <TestConnection />
    </>
  );
}

function desktopSummary(status: DesktopStatus) {
  switch (status.state.state) {
    case "configured": {
      const sets = desktopTools(status);
      return toolsFlag(sets) === null
        ? "Mosaic is set up in Claude Desktop."
        : `Mosaic is set up in Claude Desktop with: ${TOOLSETS.filter((set) => sets.includes(set.id))
            .map((set) => set.label)
            .join(", ")}.`;
    }
    case "missing":
      return "Claude Desktop has no settings file yet. Adding Mosaic creates it.";
    case "not-configured":
      return "Mosaic isn't in Claude Desktop's settings yet.";
    case "different":
      return `Claude Desktop runs an older Mosaic setup: ${[status.state.entry.command, ...status.state.entry.args].join(" ")}. Update it to follow the vault open in Mosaic.`;
    case "invalid":
      return `Claude Desktop's settings file isn't valid JSON, so Claude Desktop ignores every server in it (${status.state.error}). Fix the file by hand, then check again.`;
  }
}

function DesktopSetup({
  status,
  json,
  tools,
  onChange,
  onRefresh,
}: {
  status: DesktopStatus | null;
  json: string;
  tools: readonly Toolset[];
  onChange: (status: DesktopStatus) => void;
  onRefresh: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [written, setWritten] = useState(false);
  const state = status?.state.state;
  // Set up, but with other groups of tools than the switches above now ask for.
  const stale = state === "configured" && status !== null && !sameSets(desktopTools(status), tools);
  const canWrite = state === "missing" || state === "not-configured" || state === "different" || stale;
  const canRemove = state === "configured" || state === "different";
  const [removed, setRemoved] = useState(false);
  const change = async (action: "write" | "remove") => {
    setBusy(true);
    setError(null);
    try {
      onChange(await (action === "write" ? api.writeClaudeDesktopConfig([...tools]) : api.removeClaudeDesktopEntry()));
      setWritten(action === "write");
      setRemoved(action === "remove");
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(false);
    }
  };
  const write = () => change("write");
  const path = status?.path ?? "~/Library/Application Support/Claude/claude_desktop_config.json";
  return (
    <>
      {status && (
        <div className="connection-cli-status connection-desktop-status" role="status">
          {state === "configured" && <Badge>Set up</Badge>}
          <span>{desktopSummary(status)}</span>
        </div>
      )}
      {stale && (
        <p className="mds-hint connection-note">
          Your choice of tools above differs from what Claude Desktop has. Update it to apply your choice.
        </p>
      )}
      {canWrite && (
        <>
          <p className="mds-hint connection-note">
            Quit Claude Desktop first (Claude › Quit), so it doesn't overwrite the change. Your other servers are kept,
            and the previous file is saved next to it as <code>claude_desktop_config.json.bak</code>.
          </p>
          <div className="connection-actions">
            <Button variant="secondary" disabled={busy} onClick={() => void write()}>
              {busy
                ? "Saving…"
                : state === "different" || stale
                  ? "Update Mosaic in Claude Desktop"
                  : "Add Mosaic to Claude Desktop"}
            </Button>
          </div>
        </>
      )}
      {canRemove && (
        <div className="connection-actions">
          <Button variant="secondary" disabled={busy} onClick={() => void change("remove")}>
            Remove Mosaic from Claude Desktop
          </Button>
        </div>
      )}
      {removed && state === "not-configured" && (
        <p className="mds-hint connection-note" role="status">
          Removed. Your other servers and settings are unchanged; quit and reopen Claude Desktop.
        </p>
      )}
      {state === "invalid" && (
        <div className="connection-actions">
          <Button variant="secondary" onClick={onRefresh}>
            Check again
          </Button>
        </div>
      )}
      {written && state === "configured" && !stale && (
        <p className="mds-hint connection-note" role="status">
          Saved. Open Claude Desktop again; Mosaic appears under “Connectors” in the chat box.
        </p>
      )}
      {error && <Notice tone="error">{error}</Notice>}
      <CopyBlock label={`Or add by hand to ${path}`} text={json} />
      <p className="mds-hint connection-note">
        Adding by hand: put the <code>mosaic</code> entry inside the existing <code>"mcpServers"</code> (don't paste a
        second <code>"mcpServers"</code>), then quit Claude Desktop completely and open it again.
      </p>
    </>
  );
}

function probeSummary(result: ProbeResult) {
  if (!result.ok) return `The server didn't respond correctly: ${result.error ?? "unknown error"}`;
  const tools = `${result.tools} tools`;
  return result.no_vault
    ? `The server works (${tools}), but no vault opens yet: ${result.no_vault}`
    : `The server works: Claude can connect and use its ${tools}.`;
}

/** Runs the bundled server like Claude Desktop does and reports whether a client could use it. */
function TestConnection() {
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<ProbeResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const run = async () => {
    setBusy(true);
    setError(null);
    setResult(null);
    try {
      setResult(await api.testMcpConnection());
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(false);
    }
  };
  return (
    <section aria-label="Test connection">
      <p className="mds-hint connection-note">
        Test connection starts the server the way Claude does, without your terminal's settings, and checks that it
        answers.
      </p>
      <div className="connection-actions">
        <Button variant="secondary" disabled={busy} onClick={() => void run()}>
          {busy ? "Testing…" : "Test connection"}
        </Button>
      </div>
      {result && (
        <Notice tone={result.ok ? (result.no_vault ? "warning" : "neutral") : "error"}>
          {probeSummary(result)}
          {!result.ok && result.stderr && <pre className="connection-stderr">{result.stderr}</pre>}
        </Notice>
      )}
      {error && <Notice tone="error">{error}</Notice>}
    </section>
  );
}

function WorkflowChainSettings({ root }: { root: string }) {
  const depth = useVaultValue(root, DEPTH);
  const id = useId();
  return (
    <>
      <SettingRow
        label="Maximum agent-generated depth"
        controlId={id}
        hintId={`${id}-hint`}
        hint="An event workflow may create a note that triggers another workflow. Mosaic tracks the chain, prevents repeated workflow/event/note cycles, and stops after this depth. Use 0 to prevent agent-originated chains."
      >
        <select
          id={id}
          className="mds-input"
          aria-label="Maximum workflow chain depth"
          aria-describedby={`${id}-hint${depth.error ? ` ${depth.errorId}` : ""}`}
          disabled={depth.disabled}
          value={depth.value ?? 0}
          onChange={(event) => void depth.save(Number(event.target.value), event.currentTarget)}
        >
          {Array.from({ length: 11 }, (_, value) => (
            <option key={value} value={value}>
              {value}
            </option>
          ))}
        </select>
      </SettingRow>
      {depth.loading && <Notice>Loading workflow chain settings…</Notice>}
      {depth.busy && (
        <p className="mds-hint connection-note" role="status">
          Saving workflow chain depth…
        </p>
      )}
      {depth.error && (
        <div id={depth.errorId}>
          <Notice tone="error">
            {depth.error}
            {depth.unavailable && (
              <>
                {" "}
                <Button variant="secondary" disabled={depth.loading} onClick={depth.retry}>
                  Retry workflow chain settings
                </Button>
              </>
            )}
          </Notice>
        </div>
      )}
    </>
  );
}
function WorkflowTimeLimit({ root }: { root: string }) {
  const minutes = useVaultValue(root, RUN_MINUTES);
  const id = useId();
  const choices = [...new Set([...RUN_MINUTE_CHOICES, minutes.value ?? 30])].sort((a, b) => a - b);
  return (
    <>
      <SettingRow
        label="Workflow time limit"
        controlId={id}
        hintId={`${id}-hint`}
        hint="A workflow run still going after this long is stopped, so a run that hangs or loops can't hold its workflow or keep changing the vault."
      >
        <select
          id={id}
          className="mds-input"
          aria-describedby={`${id}-hint${minutes.error ? ` ${minutes.errorId}` : ""}`}
          disabled={minutes.disabled}
          value={minutes.value ?? 30}
          onChange={(event) => void minutes.save(Number(event.target.value), event.currentTarget)}
        >
          {choices.map((value) => (
            <option key={value} value={value}>
              {value < 60 ? `${value} minutes` : `${value / 60} ${value === 60 ? "hour" : "hours"}`}
            </option>
          ))}
        </select>
      </SettingRow>
      {minutes.busy && (
        <p className="mds-hint connection-note" role="status">
          Saving the workflow time limit…
        </p>
      )}
      {minutes.error && (
        <div id={minutes.errorId}>
          <Notice tone="error">
            {minutes.error}
            {minutes.unavailable && (
              <>
                {" "}
                <Button variant="secondary" disabled={minutes.loading} onClick={minutes.retry}>
                  Retry the workflow time limit
                </Button>
              </>
            )}
          </Notice>
        </div>
      )}
    </>
  );
}
function AgentRules({ root }: { root: string }) {
  const rules = useVaultValue(root, RULES);
  const entries = useVault((state) => state.entries);
  const picker = useUi((state) => state.picker);
  const addRef = useRef<HTMLButtonElement>(null);
  const pickerOpener = useRef<HTMLElement | null>(null);
  const id = useId();
  useEffect(() => {
    if (!picker && pickerOpener.current) {
      rules.restoreFocus(pickerOpener.current);
      pickerOpener.current = null;
    }
  }, [picker, rules.restoreFocus]);
  const hiddenEntries = useVault((state) => state.hiddenEntries);
  // Compared as the backend matches rules, so `private` can't be added beside `Private`.
  const ruled = new Set(rules.value?.map((rule) => pathKey(rule.path)));
  const folders = entries.filter((entry) => entry.is_dir && !ruled.has(pathKey(entry.path)));
  const existing = new Set([...entries, ...hiddenEntries].map((entry) => pathKey(entry.path)));
  // A rule whose folder was renamed or moved outside Mosaic protects nothing any more.
  const missing = (path: string) => entries.length > 0 && path !== "" && !existing.has(pathKey(path));
  const pick = (opener: HTMLElement, placeholder: string, onPick: (path: string) => void) => {
    pickerOpener.current = opener;
    useUi.getState().openPicker({
      placeholder,
      items: folders.map((folder) => ({
        id: folder.path,
        label: folder.path.split("/").pop()!,
        detail: folder.path.includes("/") ? folder.path : undefined,
      })),
      hint: "↵ choose · esc cancel",
      onPick: (item) => onPick(item.id),
    });
  };
  return (
    <section aria-label="Agent folder rules" data-section="agent-folder-rules">
      <p className="mds-hint connection-note">
        <strong>Review changes:</strong> agents' edits, new files and deletions wait for you under AI activity, where
        you see each change and accept or reject it; nothing changes until you do. <strong>Read-only:</strong> agents
        can read and search it but not change, move or delete anything. <strong>Hidden:</strong> agents can't see it at
        all: it's left out of listings, search and backlinks. This applies to the MCP server and the <code>mosaic</code>{" "}
        command, never to you.
      </p>
      {rules.loading && <Notice>Loading folder rules…</Notice>}
      {rules.value?.length === 0 && <p className="mds-hint connection-note">No folder rules yet.</p>}
      {rules.value?.map((rule, index) => (
        <SettingRow
          key={rule.path}
          label={rule.path}
          controlId={`${id}-${index}`}
          hint={
            missing(rule.path)
              ? "Not found in the vault: it may have been renamed or moved outside Mosaic. Choose its folder again or remove the rule."
              : undefined
          }
        >
          {missing(rule.path) && <Badge>Missing</Badge>}
          <select
            id={`${id}-${index}`}
            className="mds-input"
            value={rule.access}
            aria-label={`Access for ${rule.path}`}
            aria-describedby={rules.error ? rules.errorId : undefined}
            disabled={rules.disabled}
            onChange={(event) =>
              void rules.save(
                rules.value!.map((current, position) =>
                  position === index ? { ...current, access: event.target.value as AgentRule["access"] } : current,
                ),
                event.currentTarget,
              )
            }
          >
            <option value="review">Review changes</option>
            <option value="read-only">Read-only</option>
            <option value="hidden">Hidden</option>
          </select>
          {missing(rule.path) && (
            <Button
              variant="secondary"
              disabled={rules.disabled || !folders.length}
              onClick={(event) =>
                pick(
                  event.currentTarget,
                  `Which folder is ${rule.path} now?`,
                  (path) =>
                    void rules.save(
                      rules.value!.map((current, position) => (position === index ? { ...current, path } : current)),
                    ),
                )
              }
            >
              Choose folder…
            </Button>
          )}
          <IconButton
            label={`Remove the rule for ${rule.path}`}
            disabled={rules.disabled}
            onClick={() =>
              void rules.save(
                rules.value!.filter((_, position) => position !== index),
                addRef.current,
              )
            }
          >
            <X aria-hidden="true" />
          </IconButton>
        </SettingRow>
      ))}
      <Button
        ref={addRef}
        variant="secondary"
        disabled={rules.disabled || !folders.length}
        aria-describedby={rules.error ? rules.errorId : undefined}
        onClick={(event) =>
          pick(
            event.currentTarget,
            "Which folder should agents treat differently?",
            (path) => void rules.save([...(rules.value ?? []), { path, access: "review" }]),
          )
        }
      >
        Add a folder…
      </Button>
      {!rules.disabled && !folders.length && (
        <p className="mds-hint connection-note">No more folders are available to add.</p>
      )}
      {rules.busy && (
        <p className="mds-hint connection-note" role="status">
          Saving folder rules…
        </p>
      )}
      {rules.error && (
        <div id={rules.errorId}>
          <Notice tone="error">
            {rules.error}
            {rules.unavailable && (
              <>
                {" "}
                <Button variant="secondary" disabled={rules.loading} onClick={rules.retry}>
                  Retry folder rules
                </Button>
              </>
            )}
          </Notice>
        </div>
      )}
    </section>
  );
}
