// The note's fixed formatting toolbar: block type (Normal text, Heading 1–6), inline marks, link and lists.
// It sits above the editor's scroller, so it stays in place while the note scrolls.

import type { EditorView } from "@codemirror/view";
import type { KeyboardEvent, ReactNode } from "react";
import { Bot } from "lucide-react";
import { addWebLink } from "./selectionToolbar";
import { type ListKind, setBlockType, toggleInline, toggleList, type ToolbarState } from "./formatCommands";
import { msg, t } from "../i18n";

const isMac = typeof navigator !== "undefined" && /Mac|iP(hone|ad)/.test(navigator.platform);
const mod = isMac ? "⌘" : "Ctrl+";
const blockKey = (level: number) => (isMac ? `⌘⌥${level}` : `Ctrl+Shift+${level}`);

const BLOCKS = [
  msg("Normal text"),
  msg("Heading 1"),
  msg("Heading 2"),
  msg("Heading 3"),
  msg("Heading 4"),
  msg("Heading 5"),
  msg("Heading 6"),
];

function ToolButton(props: {
  label: string;
  shortcut?: string;
  pressed?: boolean;
  onRun: () => void;
  className?: string;
  children: ReactNode;
}) {
  const title = props.shortcut ? `${props.label} (${props.shortcut})` : props.label;
  return (
    <button
      type="button"
      className={`mds-button mds-button--quiet note-toolbar-button ${props.className ?? ""}`}
      title={title}
      aria-label={props.label}
      aria-pressed={props.pressed}
      // Keep the editor's selection: the command runs on it.
      onMouseDown={(event) => event.preventDefault()}
      onClick={props.onRun}
    >
      {props.children}
    </button>
  );
}

export function NoteToolbar({
  view,
  state,
  aiNotes = 0,
  onAiNotes,
}: {
  view: EditorView | null;
  state: ToolbarState;
  /** How many notes for the AI the note holds: "AI notes · N" shows while there are some. */
  aiNotes?: number;
  onAiNotes?: (button: HTMLElement) => void;
}) {
  const act = (command: (view: EditorView) => boolean) => () => {
    if (view) command(view);
  };
  const list = (kind: ListKind) => act(toggleList(kind));
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      view?.focus();
      return;
    }
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    if ((event.target as HTMLElement).tagName === "SELECT") return;
    const items = [...event.currentTarget.querySelectorAll<HTMLElement>("button, select")];
    const index = items.indexOf(document.activeElement as HTMLElement);
    const next =
      event.key === "Home"
        ? 0
        : event.key === "End"
          ? items.length - 1
          : (index + (event.key === "ArrowRight" ? 1 : -1) + items.length) % items.length;
    event.preventDefault();
    items[next]?.focus();
  };
  return (
    // biome-ignore lint/a11y/noNoninteractiveElementInteractions: a11y baseline
    <div className="note-toolbar" role="toolbar" aria-label={t("Format text")} onKeyDown={onKeyDown}>
      <select
        className="mds-input note-toolbar-block"
        aria-label={t("Text style")}
        title={t("Text style ({blockKey} … {blockKey2})", { blockKey: blockKey(0), blockKey2: blockKey(6) })}
        value={state.block ?? 0}
        disabled={state.block === null}
        onChange={(event) => {
          if (view) setBlockType(Number(event.target.value))(view);
        }}
      >
        {BLOCKS.map((label, level) => (
          <option key={level} value={level} title={blockKey(level)}>
            {t(label)}
          </option>
        ))}
      </select>
      <span className="note-toolbar-divider" aria-hidden="true" />
      <ToolButton label={t("Bold")} shortcut={`${mod}B`} onRun={act(toggleInline("**"))} className="strong">
        {t("B")}
      </ToolButton>
      <ToolButton label={t("Italic")} shortcut={`${mod}I`} onRun={act(toggleInline("*"))} className="emphasis">
        {t("I")}
      </ToolButton>
      <ToolButton label={t("Strikethrough")} shortcut={`${mod}⇧X`} onRun={act(toggleInline("~~"))} className="strike">
        {t("S")}
      </ToolButton>
      <ToolButton label={t("Inline code")} shortcut={`${mod}E`} onRun={act(toggleInline("`"))} className="code">
        {"</>"}
      </ToolButton>
      <ToolButton label={t("Link")} shortcut={`${mod}K`} onRun={act(addWebLink)}>
        ↗
      </ToolButton>
      <span className="note-toolbar-divider" aria-hidden="true" />
      <ToolButton label={t("Bullet list")} pressed={state.list === "bullet"} onRun={list("bullet")}>
        •≡
      </ToolButton>
      <ToolButton label={t("Numbered list")} pressed={state.list === "ordered"} onRun={list("ordered")}>
        1≡
      </ToolButton>
      <ToolButton label={t("Checklist")} pressed={state.list === "task"} onRun={list("task")}>
        ☑
      </ToolButton>
      {aiNotes > 0 && onAiNotes && (
        <button
          type="button"
          className="mds-button mds-button--quiet note-toolbar-button note-toolbar-ai-notes"
          aria-label={t("Notes for the AI: {aiNotes}", { aiNotes })}
          aria-haspopup="menu"
          title={t("Notes left for the AI in this note: go to one, or ask the AI to apply them")}
          onMouseDown={(event) => event.preventDefault()}
          onClick={(event) => onAiNotes(event.currentTarget)}
        >
          <Bot size={14} aria-hidden="true" />
          {t("AI notes · {aiNotes}", { aiNotes })}
        </button>
      )}
    </div>
  );
}
