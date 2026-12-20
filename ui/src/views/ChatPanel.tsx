import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { sessionGeneration } from "../state/vaultSession";
import { Bot, Paperclip, Plus, Save, TextSelect, X } from "lucide-react";
import { Badge, Button, IconButton, Notice } from "../design-system/components";
import { ChatComposer } from "../design-system/patterns";
import { api } from "../ipc/api";
import { errorMessage, type Agent, type AgentRule, type ClaudeInfo } from "../ipc/types";
import { chatAsMarkdown, listenToChat, useChat } from "../state/chat";
import type { ChatItem } from "../state/chatTypes";
import { hiddenFromAi } from "../state/runOn";
import { useUi } from "../state/ui";
import { useVault } from "../state/vault";
import { useWorkspace } from "../state/workspace";
import { isSpecialTab } from "./specialTabs";
import { TranscriptItem, openTranscriptLink } from "./Transcript";
import { DesignSystemScope } from "./DesignSystemScope";
import { dayStamp } from "../daily";
import { noteSelection } from "../editor/noteViews";
import { vaultPrefs } from "../state/vaultPreferences";
import "../design-system/patterns.css";
import "./workflowStatus.css";
import "./chatPanel.css";
import { t, tc, tx } from "../i18n";

const noteName = (path: string) => (path.split("/").pop() ?? path).replace(/\.md$/i, "");
export function ChatPanel({ id }: { id: string }) {
  const chat = useChat((state) => state.chats[id]);
  const root = useChat((state) => state.root);
  if (!chat)
    return (
      <DesignSystemScope className="chat chat-unavailable" role="group" aria-label={t("Chat")}>
        <Notice>{t("This chat is no longer available.")}</Notice>
        <Button variant="secondary" disabled={!root} onClick={() => useUi.getState().showChat()}>
          {t("New chat")}
        </Button>
      </DesignSystemScope>
    );
  return <ConversationView key={`${root}:${id}`} id={id} root={root} />;
}
function ConversationView({ id, root }: { id: string; root: string | null }) {
  const chat = useChat((state) => state.chats[id]);
  const { items, run, cost, noMosaic, attached, selection, agent, draft: input, model } = chat;
  const storageError = useChat((state) => state.storageError);
  const update = (patch: Partial<typeof chat>) => {
    if (current()) useChat.getState().update(id, patch);
  };
  const current = () =>
    !!root &&
    useChat.getState().root === root &&
    useVault.getState().vault?.root === root &&
    !!useChat.getState().chats[id];
  const active = useWorkspace(
    (state) => state.panes.map((pane) => pane.active).find((path) => path && !isSpecialTab(path)) ?? null,
  );
  const [claude, setClaude] = useState<ClaudeInfo | null>(null);
  const [agents, setAgents] = useState<Agent[]>([]);
  const [checkError, setCheckError] = useState<string | null>(null);
  const [checkTick, setCheckTick] = useState(0);
  const [skipped, setSkipped] = useState<string | null>(null);
  // Folder rules for AI: notes hidden from it are never offered to the chat. The backend checks
  // again on send, and treats rules it can't read as hiding everything.
  const [rules, setRules] = useState<AgentRule[]>([]);
  useEffect(() => {
    let live = true;
    api
      .agentRules()
      .then((list) => live && setRules(list))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [root]);
  const hidden = (path: string) => hiddenFromAi(rules, path);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [returnRename, setReturnRename] = useState(false);
  const saveOpener = useRef<HTMLElement | null>(null);
  const saveLock = useRef(false);
  const list = useRef<HTMLDivElement>(null);
  // Whether new output scrolls into view: only while the reader is at the end, as in a run log.
  const follow = useRef(true);
  const message = useRef<HTMLTextAreaElement>(null);
  const renameButton = useRef<HTMLButtonElement>(null);
  const pickerOpener = useRef<HTMLElement | null>(null);
  const picker = useUi((state) => state.picker);
  useEffect(() => {
    let live = true;
    listenToChat();
    setCheckError(null);
    setClaude(null);
    void api.chatCheck().then(
      (info) => {
        if (live) setClaude(info);
      },
      (cause) => {
        if (live) setCheckError(errorMessage(cause));
      },
    );
    void api.agents().then(
      (result) => {
        if (live) setAgents(result);
      },
      () => {
        if (live) setAgents([]);
      },
    );
    return () => {
      live = false;
    };
  }, [checkTick]);
  useEffect(() => {
    if (list.current && follow.current) list.current.scrollTop = list.current.scrollHeight;
  }, [items, run]);
  useEffect(() => {
    if (!picker && pickerOpener.current) {
      pickerOpener.current.focus({ preventScroll: true });
      pickerOpener.current = null;
    }
  }, [picker]);
  useEffect(() => {
    if (!renaming && returnRename) {
      renameButton.current?.focus({ preventScroll: true });
      setReturnRename(false);
    }
  }, [renaming, returnRename]);
  useEffect(() => {
    if (!saving && saveOpener.current) {
      if (saveOpener.current.isConnected) saveOpener.current.focus({ preventScroll: true });
      saveOpener.current = null;
    }
  }, [saving]);
  const candidate = active && !isSpecialTab(active) ? active : (attached[0] ?? null);
  const activeNote = candidate !== skipped && !(candidate && hiddenFromAi(rules, candidate)) ? candidate : null;
  const context = useMemo(
    () => [...new Set([...(activeNote ? [activeNote] : []), ...attached])].filter((path) => !hiddenFromAi(rules, path)),
    [activeNote, attached, rules],
  );
  const send = () => {
    if (!current() || run !== null || !claude?.path) return;
    let text = input.trim(),
      chosen = agent;
    // `/name …` starts an agent. A message that only starts with a slash (`/Users/me/x.md is…`,
    // `/tmp is full`) is sent as written; a lone `/name` that is no agent is most likely a typo.
    const slash = /^\/([\p{L}\p{N}-]+)(?:\s+([\s\S]*))?$/u.exec(text);
    if (slash) {
      const found = agents.find((entry) => entry.name === slash[1].toLowerCase());
      if (found) {
        chosen = found.name;
        text = slash[2] ?? "";
      } else if (slash[2] === undefined)
        return setError(
          t("No agent named “{value}” in {agents_folder}/.", {
            value: slash[1],
            agents_folder: vaultPrefs().agents_folder,
          }),
        );
    }
    if (!text && !chosen) return;
    setError(null);
    // Sending shows the answer as it comes, wherever the reader was.
    follow.current = true;
    update({ draft: "", selection: null });
    void useChat.getState().send(id, text || "Go ahead.", context, activeNote, chosen, selection, model || null);
  };
  const onKey = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      if (run === null) send();
    }
  };
  const attach = (opener: HTMLElement) => {
    if (!current()) return;
    pickerOpener.current = opener;
    const notes = useVault
      .getState()
      .entries.filter(
        (entry) =>
          !entry.is_dir &&
          entry.path.toLowerCase().endsWith(".md") &&
          !context.includes(entry.path) &&
          !hidden(entry.path),
      );
    useUi.getState().openPicker({
      placeholder: t("Attach a note to the chat"),
      items: notes.map((note) => ({ id: note.path, label: noteName(note.path), detail: note.path })),
      hint: tc("keyboard hint", "↵ attach · esc cancel"),
      onPick: (item) => {
        if (current()) update({ attached: [...new Set([...useChat.getState().chats[id].attached, item.id])] });
      },
    });
  };
  const attachSelection = () => {
    if (candidate && candidate !== skipped && hidden(candidate))
      return setError(t("This note is hidden from AI, so the chat can't use it."));
    if (!activeNote) return setError(t("Open a note and select some text first."));
    const picked = noteSelection(activeNote);
    if (!picked) return setError(t("Select some text in the open note first."));
    if (picked.text.length > 20_000)
      return setError(t("That selection is too large to attach (maximum 20,000 characters)."));
    update({ selection: { path: picked.path, text: picked.text } });
    setError(null);
    message.current?.focus();
  };
  const save = async (opener: HTMLElement) => {
    if (!current() || saveLock.current || run !== null || !items.length) return;
    const generation = sessionGeneration();
    saveLock.current = true;
    saveOpener.current = opener;
    setSaving(true);
    setError(null);
    const first = items.find((item) => item.kind === "user") as Extract<ChatItem, { kind: "user" }> | undefined;
    const words = (first?.text ?? "Chat")
      .replace(/[\\/:*?"<>|#^[\]]/g, "")
      .split(/\s+/)
      .slice(0, 6)
      .join(" ");
    const time = new Date().toTimeString().slice(0, 5).replace(":", "");
    const path = `${vaultPrefs().agents_folder}/Chats/${dayStamp()} ${time} ${words}.md`.replace(/\s+\.md$/, ".md");
    try {
      await api.create(path, `# ${words}\n\n${chatAsMarkdown(items)}\n`, generation);
      if (current()) await useWorkspace.getState().open(path, { newTab: true });
    } catch (cause) {
      if (current()) setError(errorMessage(cause));
    } finally {
      saveLock.current = false;
      setSaving(false);
    }
  };
  const rename = async () => {
    if (!current() || renaming) return;
    setRenaming(true);
    try {
      const title = await useUi.getState().askText({ title: t("Rename chat"), value: chat.title });
      if (current() && title?.trim()) update({ title: title.trim() });
    } finally {
      setRenaming(false);
      if (current()) setReturnRename(true);
    }
  };
  return (
    <DesignSystemScope className="chat chat-panel workflow-status-scope" role="group" aria-label={t("Chat")}>
      <header className="chat-panel-heading">
        <div>
          <h1>{chat.title}</h1>
          <p className="mds-hint">
            {t("Claude Code ·")} {model || t("Default model")}
          </p>
        </div>
        <Button ref={renameButton} disabled={renaming || saving} onClick={() => void rename()}>
          {t("Rename")}
        </Button>
      </header>
      {storageError && <Notice tone="error">{storageError}</Notice>}
      {checkError ? (
        <Notice tone="error">
          {checkError}
          <Button variant="secondary" onClick={() => setCheckTick((tick) => tick + 1)}>
            {t("Retry connection check")}
          </Button>
        </Notice>
      ) : !claude ? (
        <Notice>{t("Checking Claude Code…")}</Notice>
      ) : !claude.path ? (
        <Notice>
          {tx(
            "Chat uses Claude Code, which isn't installed. Install it from claude.com/claude-code, run <code>claude</code> once in a terminal to log in, then retry.",
            { code: (text) => <code>{text}</code> },
          )}
          <Button variant="secondary" onClick={() => setCheckTick((tick) => tick + 1)}>
            {t("Retry connection check")}
          </Button>
        </Notice>
      ) : (
        <>
          {/** biome-ignore lint/a11y/noNoninteractiveElementInteractions: a11y baseline */}
          {/** biome-ignore lint/a11y/useKeyWithClickEvents: a11y baseline */}
          <div
            className="chat-list mds-transcript"
            ref={list}
            role="region"
            aria-label={t("Chat transcript")}
            // biome-ignore lint/a11y/noNoninteractiveTabindex: a11y baseline
            tabIndex={0}
            onScroll={() => {
              const el = list.current;
              if (el) follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
            }}
            onClick={(event) => {
              if (current()) openTranscriptLink(event, (cause) => setError(errorMessage(cause)));
            }}
          >
            {!items.length && (
              <div className="chat-empty">
                <Bot size={22} aria-hidden="true" />
                <p>
                  {t(
                    "Ask Claude about your notes, or to change them. Changes appear in AI activity, with Undo; in folders you review, they wait for you.",
                  )}
                </p>
                {!!agents.length && (
                  <div className="chat-starters">
                    {agents.map((entry) => (
                      <Button
                        variant="secondary"
                        key={entry.name}
                        title={entry.description}
                        onClick={() => {
                          update({ agent: entry.name });
                          message.current?.focus();
                        }}
                      >
                        {entry.title}
                      </Button>
                    ))}
                  </div>
                )}
              </div>
            )}
            {items.map((item, index) => (
              <TranscriptItem key={index} item={item} />
            ))}
            {run !== null && (
              <p className="mds-hint" role="status">
                {t("Working…")}
              </p>
            )}
          </div>
          {noMosaic && (
            <Notice tone="warning">
              {t(
                "Mosaic's tools weren't connected for that answer: Claude could read files but not change them through Mosaic.",
              )}
            </Notice>
          )}
          {error && <Notice tone="error">{error}</Notice>}
          <ChatComposer
            value={input}
            onChange={(draft) => update({ draft })}
            onSend={send}
            onStop={() => {
              if (current()) useChat.getState().stop(id);
            }}
            busy={run !== null}
            canSend={!!input.trim() || !!agent}
            messageLabel={t("Message to Claude")}
            textareaProps={{
              ref: message,
              disabled: false,
              onKeyDown: onKey,
              placeholder: agent
                ? t("Anything to add for this agent? (↵ to run)")
                : agents.length
                  ? t("Ask Claude… (↵ to send, /agent to run one)")
                  : t("Ask Claude… (↵ to send)"),
            }}
            model={model}
            onModelChange={(value) => update({ model: value })}
            modelOptions={[
              { value: "", label: t("Default model") },
              { value: "sonnet", label: t("Sonnet") },
              { value: "opus", label: t("Opus") },
              { value: "haiku", label: t("Haiku") },
            ]}
            sendVariant="secondary"
            stopVariant="secondary"
            annotation={cost > 0 ? <Badge title={t("What this chat has cost so far")}>${cost.toFixed(2)}</Badge> : null}
            footerStart={
              <>
                <IconButton
                  label={t("New chat")}
                  disabled={!items.length || saving}
                  onClick={() => useUi.getState().showChat()}
                >
                  <Plus aria-hidden="true" />
                </IconButton>
                <IconButton
                  label={t("Save as note")}
                  disabled={!items.length || run !== null || saving}
                  onClick={(event) => void save(event.currentTarget)}
                >
                  <Save aria-hidden="true" />
                </IconButton>
              </>
            }
            attachmentContent={
              <>
                {agent && (
                  <span className="mds-attachment" title={agents.find((entry) => entry.name === agent)?.description}>
                    <Bot size={14} aria-hidden="true" />
                    {agents.find((entry) => entry.name === agent)?.title ?? agent}
                    <IconButton
                      label={t("Don't use this agent")}
                      onClick={() => {
                        update({ agent: null });
                        message.current?.focus();
                      }}
                    >
                      <X />
                    </IconButton>
                  </span>
                )}
                {context.map((path) => (
                  <span className="mds-attachment" key={path} title={path}>
                    {noteName(path)}
                    <IconButton
                      label={t("Detach {noteName}", { noteName: noteName(path) })}
                      onClick={() => {
                        if (path === activeNote) setSkipped(path);
                        update({ attached: attached.filter((entry) => entry !== path) });
                        message.current?.focus();
                      }}
                    >
                      <X />
                    </IconButton>
                  </span>
                ))}
                {selection && (
                  <span className="mds-attachment" title={selection.text}>
                    <TextSelect size={14} aria-hidden="true" />
                    {t("Selection from {noteName}", { noteName: noteName(selection.path) })}
                    <IconButton
                      label={t("Detach selected text")}
                      onClick={() => {
                        update({ selection: null });
                        message.current?.focus();
                      }}
                    >
                      <X />
                    </IconButton>
                  </span>
                )}
                <IconButton label={t("Attach selected text from the open note")} onClick={attachSelection}>
                  <TextSelect aria-hidden="true" />
                </IconButton>
                <IconButton label={t("Attach a note")} onClick={(event) => attach(event.currentTarget)}>
                  <Paperclip aria-hidden="true" />
                </IconButton>
              </>
            }
          />
        </>
      )}
    </DesignSystemScope>
  );
}
