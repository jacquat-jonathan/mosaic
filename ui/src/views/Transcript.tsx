import { memo, type MouseEvent } from "react";
import { Button, Notice } from "../design-system/components";
import { ToolActivity, TranscriptMessage } from "../design-system/patterns";
import { handleRenderedLinkClick, renderMarkdown } from "../markdown";
import { offerIfAmbiguous } from "../linkChoices";
import { resolveLink } from "../links";
import type { ChatItem } from "../state/chatTypes";
import { useVault } from "../state/vault";
import { useWorkspace } from "../state/workspace";
import { jumpToPdfSubpath } from "../viewers/pdfJump";
import { useUi } from "../state/ui";

import "./transcript.css";
import { t, tc } from "../i18n";

const noteName = (p: string) => (p.split("/").pop() ?? p).replace(/\.md$/i, "");

/** Whether two items show the same: their fields, and one level into a selection. */
function sameItem(a: ChatItem, b: ChatItem) {
  if (a === b) return true;
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = Object.keys(left);
  if (keys.length !== Object.keys(right).length) return false;
  return keys.every((key) => {
    const [x, y] = [left[key], right[key]];
    if (x === y) return true;
    if (!x || !y || typeof x !== "object" || typeof y !== "object") return false;
    return JSON.stringify(x) === JSON.stringify(y);
  });
}

/**
 * One transcript line. Memoised by content: a log is reduced again on every new event, and
 * rendering an answer runs Markdown and DOMPurify, so only lines that changed render again.
 */
export const TranscriptItem = memo(
  function TranscriptItem({ item }: { item: ChatItem }) {
    return <TranscriptLine item={item} />;
  },
  (previous, next) => sameItem(previous.item, next.item),
);

function TranscriptLine({ item }: { item: ChatItem }) {
  switch (item.kind) {
    case "user":
      return (
        <TranscriptMessage speaker="user">
          {item.agent && <p className="mds-hint">{item.agent}</p>}
          {(item.selection || item.model) && (
            <p className="mds-hint">
              {item.selection ? t("Selection from {noteName}", { noteName: noteName(item.selection.path) }) : ""}
              {item.selection && item.model ? " · " : ""}
              {item.model ?? ""}
            </p>
          )}
          {item.text}
        </TranscriptMessage>
      );
    case "text": {
      const { entries, aliases } = useVault.getState();
      const html = renderMarkdown(item.text, (target) => resolveLink(target, entries, null, aliases));
      return (
        <TranscriptMessage speaker="assistant">
          {/* biome-ignore lint/security/noDangerouslySetInnerHtml: renderMarkdown sanitizes output with DOMPurify */}
          <div className="md-render" dangerouslySetInnerHTML={{ __html: html }} />
        </TranscriptMessage>
      );
    }
    case "tool":
      return (
        <ToolActivity
          summary={item.summary}
          writes={item.writes}
          state={item.error ? "failed" : item.review !== null ? "needs-review" : item.done ? "completed" : "running"}
        >
          {item.path ? (
            <Button variant="secondary" data-path={item.path} aria-label={t("Open {path}", { path: item.path })}>
              {item.path}
            </Button>
          ) : (
            <p>{item.summary}</p>
          )}
          {item.error && <Notice tone="error">{item.error}</Notice>}
          {item.review !== null && (
            <Button
              variant="secondary"
              onClick={() => useUi.getState().setSidebarTab("activity")}
              title={t("Waiting for your review in AI activity")}
            >
              {tc("tool activity", "proposed — review")}
            </Button>
          )}
        </ToolActivity>
      );
    case "error":
      return <Notice tone="error">{item.text}</Notice>;
  }
}

/** Clicks on links in answers and on tool lines open the note; web links open in the browser. */
export function openTranscriptLink(e: MouseEvent, onError?: (cause: unknown) => void) {
  const { entries, aliases } = useVault.getState();
  const openNote = (path: string, _newTab?: boolean, subpath: string | null = null) => {
    if (!entries.some((x) => x.path === path)) return;
    const opening = useWorkspace
      .getState()
      .open(path, { newTab: true })
      .then(() => jumpToPdfSubpath(path, subpath));
    if (onError) void opening.catch(onError);
  };
  const tool = (e.target as Element).closest?.<HTMLElement>("[data-path]");
  if (tool?.dataset.path) return openNote(tool.dataset.path);
  handleRenderedLinkClick(e, {
    resolve: (target, markdown) => resolveLink(target, entries, null, aliases, markdown),
    openNote,
    onOpen: (target, markdown, path, newTab) => offerIfAmbiguous(target, markdown, null, path, newTab),
    onError,
  });
}
