import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  Eye,
  FilePenLine,
  FilePlus2,
  FileX2,
  FolderInput,
  History as HistoryIcon,
  Inbox,
  Layers,
  Replace,
  Tags,
  Trash2,
  Undo2,
} from "lucide-react";
import { Button, Notice } from "../design-system/components";
import { ChangeRow } from "../design-system/patterns";
import { api, onVaultChanged } from "../ipc/api";
import { errorMessage, type Proposal, type Version } from "../ipc/types";
import { useReview } from "../state/review";
import { reloadClean, skippedText } from "../state/tagRename";
import { ReviewModal, proposalWho } from "./ReviewModal";
import { useUi } from "../state/ui";
import { useVault } from "../state/vault";
import { useWorkspace } from "../state/workspace";
import { ago } from "../time";
import { what, who } from "./history";
import { DesignSystemScope } from "./DesignSystemScope";
import "../design-system/patterns.css";
import "./activityPanel.css";
import { msgc, t, tn, tx, type MessageKey } from "../i18n";
import { dateTime } from "../i18n/format";

/**
 * How an operation's row looks and reads, from the summary the core gave it ("Renamed #a to #b",
 * "Merged #a into #b", "Replaced “a” with “b”", "Removed “a”", "Moved 3 items to the Trash", each
 * also as "Undid: …" or "Redid: …"; see `summary` in the core's api/tags.rs, replace.rs, api/trash.rs):
 * its icon, what its changes are counted in, and what its Undo does. One it doesn't know is
 * counted in changes.
 */
function operationLook(summary: string) {
  const did = summary.replace(/^(Undid|Redid): /, "");
  if (/^Moved .* to the Trash$/.test(did))
    return {
      Icon: Trash2,
      count: (n: number) => tn(n, "{count} file", "{count} files"),
      undo: t("Undo it for every file it moved"),
    };
  if (/^(Replaced|Removed) /.test(did))
    return {
      Icon: Replace,
      count: (n: number) => tn(n, "{count} file", "{count} files"),
      undo: t("Undo it in every file it changed"),
    };
  if (/^(Renamed|Merged) #/.test(did))
    return {
      Icon: Tags,
      count: (n: number) => tn(n, "{count} note", "{count} notes"),
      undo: t("Undo it in every note it changed"),
    };
  return { Icon: Layers, count: (n: number) => tn(n, "{count} change", "{count} changes"), undo: t("Undo all of it") };
}

/** What a proposal does, as its row's heading. */
const PROPOSAL_ACTIONS: Record<string, MessageKey> = {
  created: msgc("proposal", "Created"),
  edited: msgc("proposal", "Edited"),
  deleted: msgc("proposal", "Deleted"),
  renamed: msgc("proposal", "Renamed"),
};

const noteName = (path: string) => path.split("/").pop()!.replace(/\.md$/, "");
const folder = (path: string) => (path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "");
const actionLabel = (action: string) => action.charAt(0).toUpperCase() + action.slice(1);
const changeIcon = (action: string) =>
  action === "created" ? FilePlus2 : action === "deleted" ? FileX2 : action === "renamed" ? FolderInput : FilePenLine;
const stamp = (time: number) => (
  <time dateTime={new Date(time).toISOString()} title={dateTime(new Date(time))}>
    {ago(time)}
  </time>
);

export function ActivityPanel() {
  const root = useVault((state) => state.vault?.root);
  return <Ledger key={root} root={root} />;
}
function Ledger({ root }: { root?: string }) {
  const pending = useReview((state) => state.pending);
  const initialized = useReview((state) => state.initialized);
  const history = useUi((state) => state.history);
  const [open, setOpen] = useState<Proposal | null>(null);
  const [restore, setRestore] = useState(false);
  const opener = useRef<HTMLElement | null>(null);
  const historyOpener = useRef<HTMLElement | null>(null);
  const title = useRef<HTMLHeadingElement>(null);
  const firstReview = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open && restore) {
      (opener.current?.isConnected ? opener.current : (firstReview.current ?? title.current))?.focus({
        preventScroll: true,
      });
      opener.current = null;
      setRestore(false);
    }
  }, [open, restore]);
  useEffect(() => {
    if (!history && historyOpener.current) {
      if (historyOpener.current.isConnected) historyOpener.current.focus({ preventScroll: true });
      historyOpener.current = null;
    }
  }, [history]);
  return (
    <>
      <DesignSystemScope className="workspace-page activity-ledger" role="group" aria-label={t("Activity and review")}>
        <header className="activity-heading">
          <h1 ref={title} tabIndex={-1}>
            {t("Activity & review")}
          </h1>
          <p className="mds-hint">{t("Decide on proposed changes, then browse file history.")}</p>
        </header>
        {pending.length ? (
          <section className="activity-review-inbox" aria-label={t("Waiting for your review")}>
            <h2>
              <Inbox size={17} aria-hidden="true" /> {t("Waiting for your review · {count}", { count: pending.length })}
            </h2>
            <div role="list">
              {[...pending]
                .sort((a, b) => a.created - b.created)
                .map((proposal, index) => (
                  <ChangeRow
                    key={proposal.id}
                    name={noteName(proposal.path)}
                    path={folder(proposal.path)}
                    actor={proposalWho(proposal)}
                    action={
                      PROPOSAL_ACTIONS[proposal.action]
                        ? t(PROPOSAL_ACTIONS[proposal.action])
                        : actionLabel(proposal.action)
                    }
                    time={stamp(proposal.updated)}
                    stale={proposal.stale}
                    icon={<Inbox size={16} aria-hidden="true" />}
                    rowProps={{ role: "listitem" }}
                  >
                    <Button
                      ref={index === 0 ? firstReview : undefined}
                      variant="secondary"
                      onClick={(event) => {
                        if (useVault.getState().vault?.root !== root) return;
                        opener.current = event.currentTarget;
                        setOpen(proposal);
                      }}
                    >
                      <Eye aria-hidden="true" />
                      {t("Review")}
                    </Button>
                  </ChangeRow>
                ))}
            </div>
          </section>
        ) : (
          <Notice>{initialized ? t("No changes waiting for review.") : t("Loading reviews…")}</Notice>
        )}
        <section aria-label={t("Applied changes")}>
          <h2>{t("Applied changes")}</h2>
          <Activity
            root={root}
            onHistory={(version, button) => {
              historyOpener.current = button;
              useUi.getState().openHistory(version.path, version.action === "renamed" ? undefined : version.id);
            }}
          />
        </section>
      </DesignSystemScope>
      {open && (
        <ReviewModal
          returnFocusRef={opener}
          proposal={open}
          onClose={() => {
            setOpen(null);
            setRestore(true);
          }}
        />
      )}
    </>
  );
}
function Activity({ root, onHistory }: { root?: string; onHistory(version: Version, opener: HTMLElement): void }) {
  const [items, setItems] = useState<Version[] | null>(null);
  const [problem, setProblem] = useState<{ id: number; message: string } | null>(null);
  const [undone, setUndone] = useState<Set<number>>(new Set());
  const [busy, setBusy] = useState<number | null>(null);
  const lock = useRef(false);
  const live = useRef(false);
  const request = useRef(0);
  const undoOpener = useRef<HTMLElement | null>(null);
  const current = () => live.current && !!root && useVault.getState().vault?.root === root;
  const load = useCallback(async () => {
    const generation = ++request.current;
    try {
      const next = await api.aiActivity();
      if (!live.current || useVault.getState().vault?.root !== root || request.current !== generation) return;
      setItems([...next].sort((a, b) => b.time - a.time || b.id - a.id));
      setProblem((previous) => (previous?.id === -1 ? null : previous));
    } catch (cause) {
      if (live.current && useVault.getState().vault?.root === root && request.current === generation)
        setProblem({ id: -1, message: errorMessage(cause) });
    }
  }, [root]);
  useEffect(() => {
    live.current = true;
    void load();
    let off: (() => void) | undefined;
    void onVaultChanged(() => void load()).then((unsubscribe) => {
      if (live.current) off = unsubscribe;
      else unsubscribe();
    });
    return () => {
      live.current = false;
      request.current++;
      off?.();
    };
  }, [load]);
  // In the commit that ends the undo, not after it: until then the pressed button is disabled
  // (or the row the focus would go to is gone), so the focus would be nowhere for a moment, and
  // whatever reads it as soon as the list shows the undo would find it on the page itself.
  useLayoutEffect(() => {
    if (busy === null && undoOpener.current) {
      if (undoOpener.current.isConnected) {
        // An undone change keeps focus on its row's history; an undone operation has none, and its
        // undo is the newest entry: focus goes to the first thing in the list that can be pressed.
        const target = (undoOpener.current as HTMLButtonElement).disabled
          ? (undoOpener.current
              .closest(".mds-change-row")
              ?.querySelector<HTMLButtonElement>('button[data-focus-target="file-history"]') ??
            undoOpener.current.closest('[role="list"]')?.querySelector<HTMLButtonElement>("button:not(:disabled)"))
          : undoOpener.current;
        target?.focus({ preventScroll: true });
      }
      undoOpener.current = null;
    }
  }, [busy]);
  const undo = async (version: Version, button: HTMLElement) => {
    if (!current() || lock.current || undone.has(version.id)) return;
    lock.current = true;
    undoOpener.current = button;
    setBusy(version.id);
    setProblem(null);
    try {
      // An operation (a tag rename, a replace, a move to the Trash) is undone whole.
      const whole = version.operation ? await api.undoOperation(version.operation.id) : null;
      if (!whole) await api.undoChange(version.id);
      if (!current()) return;
      if (whole) {
        reloadClean(whole.restored);
        void useVault.getState().refresh();
        if (whole.skipped.length) setProblem({ id: version.id, message: skippedText(whole.skipped) });
      }
      setUndone((previous) => new Set(previous).add(version.id));
      await load();
    } catch (cause) {
      if (!current()) return;
      const code = (cause as { code?: string }).code;
      setProblem({
        id: version.id,
        message:
          code === "conflict"
            ? t("The file changed again since. Open its history to pick a version.")
            : code === "already_exists"
              ? t("A file with that name exists again, so it wasn't brought back.")
              : errorMessage(cause),
      });
    } finally {
      lock.current = false;
      if (current()) setBusy(null);
    }
  };
  const problemNotice = problem?.id === -1 && (
    <Notice tone="error">
      {problem.message}
      <Button variant="secondary" onClick={() => void load()}>
        {t("Retry activity")}
      </Button>
    </Notice>
  );
  if (!items) return problemNotice || <Notice>{t("Loading…")}</Notice>;
  return (
    <>
      {problemNotice}
      {!items.length ? (
        <Notice>
          {tx(
            "No changes by AI agents yet. When an agent (or the <code>mosaic</code> command) creates, edits, moves or deletes a file, it shows up here, with one-click undo. So does a tag you rename across the vault.",
            { code: (text) => <code>{text}</code> },
          )}
        </Notice>
      ) : (
        <div role="list">
          {items.map((version) => {
            const gone = version.action === "deleted",
              Icon = changeIcon(version.action);
            const operation = version.operation;
            if (operation) {
              const look = operationLook(operation.summary);
              return (
                <ChangeRow
                  key={version.id}
                  rowProps={{ role: "listitem" }}
                  icon={<look.Icon size={16} aria-hidden="true" />}
                  name={operation.summary}
                  path=""
                  actor={who(version)}
                  action={look.count(operation.changes)}
                  time={stamp(version.time)}
                  notice={problem?.id === version.id && <Notice tone="error">{problem.message}</Notice>}
                >
                  <Button
                    variant="secondary"
                    disabled={busy !== null || undone.has(version.id)}
                    title={undone.has(version.id) ? t("Undone") : look.undo}
                    onClick={(event) => void undo(version, event.currentTarget)}
                  >
                    <Undo2 aria-hidden="true" />
                    {busy === version.id ? t("Undoing…") : undone.has(version.id) ? t("Undone") : t("Undo")}
                  </Button>
                </ChangeRow>
              );
            }
            return (
              <ChangeRow
                key={version.id}
                rowProps={{ role: "listitem" }}
                icon={<Icon size={16} aria-hidden="true" />}
                name={
                  <Button
                    className="activity-file"
                    title={version.path}
                    disabled={gone}
                    onClick={() => {
                      if (!current()) return;
                      void useWorkspace
                        .getState()
                        .open(version.path, { newTab: false })
                        .catch((cause) => {
                          if (current()) setProblem({ id: version.id, message: errorMessage(cause) });
                        });
                    }}
                  >
                    {noteName(version.path)}
                  </Button>
                }
                path={folder(version.path)}
                actor={who(version)}
                action={actionLabel(what(version))}
                time={stamp(version.time)}
                notice={problem?.id === version.id && <Notice tone="error">{problem.message}</Notice>}
              >
                <Button
                  aria-label={t("File history")}
                  data-focus-target="file-history"
                  title={t("Versions of this file")}
                  onClick={(event) => {
                    if (current()) onHistory(version, event.currentTarget);
                  }}
                >
                  <HistoryIcon aria-hidden="true" />
                  {t("History")}
                </Button>
                <Button
                  variant="secondary"
                  disabled={busy !== null || undone.has(version.id)}
                  title={undone.has(version.id) ? t("Undone") : t("Undo this change")}
                  onClick={(event) => void undo(version, event.currentTarget)}
                >
                  <Undo2 aria-hidden="true" />
                  {busy === version.id ? t("Undoing…") : undone.has(version.id) ? t("Undone") : t("Undo")}
                </Button>
              </ChangeRow>
            );
          })}
        </div>
      )}
    </>
  );
}
