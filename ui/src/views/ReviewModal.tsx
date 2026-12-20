import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { Check, X } from "lucide-react";
import { Button, Dialog, Notice, SegmentedControl, TextArea } from "../design-system/components";
import { DiffView } from "../design-system/patterns";
import { api } from "../ipc/api";
import { errorMessage, type Proposal } from "../ipc/types";
import { acceptHunks, diffLines, foldDiff, labelHunks, lineEndingChange } from "../diff";
import { useReview } from "../state/review";
import { useVault } from "../state/vault";
import { useWorkspace } from "../state/workspace";
import { ago } from "../time";
import { DesignSystemScope } from "./DesignSystemScope";
import "../design-system/patterns.css";
import "./reviewModal.css";
import { t, tc, tn, tx } from "../i18n";

export const proposalWho = (proposal: Proposal) =>
  proposal.actor ??
  (proposal.source === "cli" ? tc("who proposed a change", "mosaic command") : tc("who proposed a change", "an agent"));
/** "{who} wants to create “{name}”.", one sentence per action. */
export function proposalSentence(proposal: Proposal, name: string): string {
  const values = { who: proposalWho(proposal), name };
  return proposal.action === "created"
    ? t("{who} wants to create “{name}”.", values)
    : proposal.action === "deleted"
      ? t("{who} wants to delete “{name}”.", values)
      : proposal.action === "renamed"
        ? t("{who} wants to rename “{name}”.", values)
        : t("{who} wants to change “{name}”.", values);
}
type Props = { proposal: Proposal; onClose(): void; returnFocusRef?: RefObject<HTMLElement | null> };
export function ReviewModal(props: Props) {
  const root = useVault((state) => state.vault?.root);
  // The latest version: the agent may still be changing its proposal while the person reviews it.
  const live = useReview((state) => state.pending.find((pending) => pending.id === props.proposal.id));
  return <Review key={`${root}:${props.proposal.id}`} {...props} proposal={live ?? props.proposal} root={root} />;
}
function Review({ proposal, onClose, returnFocusRef, root }: Props & { root?: string }) {
  const [proposed, setProposed] = useState<string | null | undefined>();
  const [current, setCurrent] = useState<string | null | undefined>();
  const [rejecting, setRejecting] = useState(false);
  const [reason, setReason] = useState("");
  const [conflict, setConflict] = useState(proposal.stale ?? false);
  const [base, setBase] = useState<string | null | undefined>();
  const [showYours, setShowYours] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [loadTick, setLoadTick] = useState(0);
  const [busy, setBusy] = useState(false);
  const [decision, setDecision] = useState<"accepted" | "rejected" | null>(null);
  // The person's choice of hunks, for the content it was made on.
  const [picked, setPicked] = useState<{ lines: unknown; hunks: Set<number> } | null>(null);
  // The version of the proposal on screen (its `updated`): what Accept and Reject decide on.
  const [seen, setSeen] = useState<number>();
  const firstVersion = useRef(proposal.updated);
  const changed = proposal.updated !== firstVersion.current;
  const reasonField = useRef<HTMLTextAreaElement>(null);
  const rejectButton = useRef<HTMLButtonElement>(null);
  const lock = useRef(false);
  const mounted = useRef(true);
  const currentVault = () => mounted.current && !!root && useVault.getState().vault?.root === root;
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    let live = true;
    const version = proposal.updated;
    setError(null);
    setLoadError(false);
    setProposed(undefined);
    setCurrent(undefined);
    void Promise.all([
      api.proposalContent(proposal.id),
      api
        .read(proposal.path)
        .then((file) => file.content ?? "")
        .catch((cause) => {
          if ((cause as { code?: string }).code === "not_found") return null;
          throw cause;
        }),
    ]).then(
      ([next, existing]) => {
        if (live) {
          setProposed(next);
          setCurrent(existing);
          setSeen(version);
        }
      },
      (cause) => {
        if (live) {
          setError(errorMessage(cause));
          setLoadError(true);
        }
      },
    );
    return () => {
      live = false;
    };
  }, [proposal.id, proposal.path, proposal.updated, loadTick]);
  useEffect(() => {
    if (!conflict || base !== undefined) return;
    let live = true;
    void api.proposalBase(proposal.id).then(
      (value) => {
        if (live) setBase(value);
      },
      () => {
        if (live) setBase(null);
      },
    );
    return () => {
      live = false;
    };
  }, [conflict, base, proposal.id]);
  useEffect(() => {
    if (rejecting) reasonField.current?.focus();
  }, [rejecting]);
  const lines = useMemo(() => {
    if (proposed === undefined || current === undefined) return null;
    if (current === null) return (proposed ?? "").split("\n").map((text) => ({ op: "add" as const, text }));
    if (proposed === null) return current.split("\n").map((text) => ({ op: "del" as const, text }));
    return diffLines(current, proposed);
  }, [proposed, current]);
  const selectable =
    proposal.action === "edited" && !proposal.binary && typeof proposed === "string" && typeof current === "string";
  // One diff per version: the hunks label the same lines.
  const reviewLines = useMemo(() => (selectable && lines ? labelHunks(lines) : null), [selectable, lines]);
  const endings = useMemo(
    () => (typeof current === "string" && typeof proposed === "string" ? lineEndingChange(current, proposed) : null),
    [current, proposed],
  );
  const hunkCount = useMemo(
    () => (reviewLines ? Math.max(-1, ...reviewLines.map((line) => line.hunk ?? -1)) + 1 : 0),
    [reviewLines],
  );
  const allHunks = useMemo(() => new Set(Array.from({ length: hunkCount }, (_, index) => index)), [hunkCount]);
  // A new version of the proposal starts with every hunk selected again.
  const selectedHunks = picked && picked.lines === reviewLines ? picked.hunks : allHunks;
  const setSelectedHunks = (change: (previous: Set<number>) => Set<number>) =>
    setPicked({ lines: reviewLines, hunks: change(selectedHunks) });
  const yours = useMemo(
    () => (typeof base === "string" && typeof current === "string" ? diffLines(base, current) : null),
    [base, current],
  );
  const shown = useMemo(
    () =>
      (showYours && yours ? yours : (reviewLines ?? lines))?.map((line) => ({
        ...line,
        hunk: (line as { hunk?: number | null }).hunk ?? null,
      })) ?? null,
    [showYours, yours, reviewLines, lines],
  );
  // Unchanged stretches fold away; the person opens the gaps they want (per diff shown).
  const [opened, setOpened] = useState<{ lines: unknown; gaps: Set<number> } | null>(null);
  const openGaps = opened && opened.lines === shown ? opened.gaps : null;
  const rows = useMemo(() => (shown ? foldDiff(shown, openGaps ?? new Set()) : null), [shown, openGaps]);
  const openGap = (start: number) => setOpened({ lines: shown, gaps: new Set([...(openGaps ?? []), start]) });
  // Where each change starts, for Previous / Next change.
  const changeStarts = useMemo(
    () =>
      shown?.flatMap((line, index) =>
        line.op !== "same" && (index === 0 || shown[index - 1].op === "same") ? [index] : [],
      ) ?? [],
    [shown],
  );
  const diffBox = useRef<HTMLDivElement>(null);
  const [goingTo, setGoingTo] = useState<{ change: number; index: number } | null>(null);
  const goTo = (step: 1 | -1) => {
    if (!changeStarts.length || !rows) return;
    const change = goingTo
      ? (goingTo.change + step + changeStarts.length) % changeStarts.length
      : step > 0
        ? 0
        : changeStarts.length - 1;
    const index = changeStarts[change];
    const gap = rows.find((row) => row.kind === "gap" && index >= row.start && index < row.start + row.count);
    if (gap?.kind === "gap") openGap(gap.start);
    setGoingTo({ change, index });
  };
  useEffect(() => {
    if (!goingTo || !rows) return;
    const at = rows.findIndex((row) => row.kind === "line" && row.index === goingTo.index);
    const row = diffBox.current?.querySelectorAll(".mds-diff-line")[at];
    row?.scrollIntoView?.({ block: "center" });
  }, [goingTo, rows]);
  /** After a `conflict`: whether the agent changed the proposal (the dialog then shows the new version). */
  const proposalChanged = async () => {
    await useReview.getState().refresh();
    const now = useReview.getState().pending.find((pending) => pending.id === proposal.id);
    return !!now && now.updated !== (seen ?? proposal.updated);
  };
  const accept = async () => {
    if (!currentVault() || lock.current || decision || !lines || (selectable && selectedHunks.size === 0)) return;
    lock.current = true;
    setBusy(true);
    setError(null);
    let applied = false;
    try {
      const partial =
        selectable && selectedHunks.size < hunkCount ? acceptHunks(current!, proposed!, selectedHunks) : null;
      const path = await api.acceptProposal(proposal.id, conflict, partial, seen ?? proposal.updated);
      if (!currentVault()) return;
      applied = true;
      setDecision("accepted");
      await useReview.getState().refresh();
      if (!currentVault()) return;
      if (proposal.action !== "deleted") await useWorkspace.getState().open(path, { newTab: false });
      if (currentVault()) onClose();
    } catch (cause) {
      if (!currentVault()) return;
      if (applied)
        setError(
          t("The change was accepted, but the file could not be opened: {error}", { error: errorMessage(cause) }),
        );
      else if ((cause as { code?: string }).code === "conflict") {
        if (await proposalChanged()) return;
        setConflict(true);
        setBase(undefined);
        setLoadTick((tick) => tick + 1);
      } else setError(errorMessage(cause));
    } finally {
      lock.current = false;
      if (currentVault()) setBusy(false);
    }
  };
  const reject = async () => {
    if (!currentVault() || lock.current || decision) return;
    lock.current = true;
    setBusy(true);
    setError(null);
    try {
      await api.rejectProposal(proposal.id, reason.trim() || null, seen ?? proposal.updated);
      if (!currentVault()) return;
      setDecision("rejected");
      await useReview.getState().refresh();
      if (currentVault()) onClose();
    } catch (cause) {
      if (!currentVault()) return;
      if ((cause as { code?: string }).code === "conflict" && (await proposalChanged())) return;
      if (currentVault()) setError(errorMessage(cause));
    } finally {
      lock.current = false;
      if (currentVault()) setBusy(false);
    }
  };
  const name = proposal.path.split("/").pop()!.replace(/\.md$/, "");
  return (
    <DesignSystemScope className="review-dialog-scope">
      <Dialog
        open
        size="wide"
        title={t("Review the change to {name}", { name })}
        description={t("{path} · proposed {ago}", { path: proposal.path, ago: ago(proposal.updated) })}
        onClose={onClose}
        returnFocusRef={returnFocusRef}
        dismissible={!busy}
        actions={
          decision ? (
            <Button variant="secondary" disabled={busy} onClick={onClose}>
              {t("Close")}
            </Button>
          ) : rejecting ? (
            <>
              <Button
                disabled={busy}
                onClick={() => {
                  setRejecting(false);
                  requestAnimationFrame(() => rejectButton.current?.focus());
                }}
              >
                {t("Back")}
              </Button>
              <Button variant="secondary" disabled={busy} onClick={() => void reject()}>
                <X aria-hidden="true" />
                {busy ? t("Rejecting…") : t("Reject")}
              </Button>
            </>
          ) : (
            <>
              <Button ref={rejectButton} disabled={busy} onClick={() => setRejecting(true)}>
                <X aria-hidden="true" />
                {t("Reject…")}
              </Button>
              <Button
                variant="secondary"
                disabled={busy || lines === null || (selectable && selectedHunks.size === 0)}
                onClick={() => void accept()}
              >
                <Check aria-hidden="true" />
                {busy
                  ? t("Accepting…")
                  : conflict
                    ? t("Accept anyway")
                    : selectable && selectedHunks.size < hunkCount
                      ? t("Accept {size} of {hunkCount}", { size: selectedHunks.size, hunkCount })
                      : t("Accept")}
              </Button>
            </>
          )
        }
      >
        <p>
          {proposalSentence(proposal, name)}{" "}
          {proposal.action === "renamed"
            ? t("Accepting renames it to {to_path}.", { to_path: proposal.to_path })
            : proposal.binary
              ? proposal.action === "deleted"
                ? t("Accepting moves this binary file to the Trash.")
                : t("Accepting adds this binary file.")
              : proposal.action === "deleted"
                ? t("Accepting moves the file to the Trash.")
                : proposal.action === "created"
                  ? t("Accepting creates the file.")
                  : t("Red lines go, green lines come.")}{" "}
          {proposal.binary
            ? t("Binary changes are applied after your review.")
            : t("Accepted changes show in AI activity, with Undo.")}
        </p>
        {changed && (
          <Notice tone="warning" role="status">
            {tx(
              "<strong>The agent changed this proposal while you were reviewing it.</strong> This is its latest version; review it again before you decide.",
              { strong: (text) => <strong>{text}</strong> },
            )}
          </Notice>
        )}
        {conflict && (
          <Notice tone="warning" role="alert">
            {tx("<strong>The file changed after the agent proposed this.</strong>", {
              strong: (text) => <strong>{text}</strong>,
            })}{" "}
            {proposal.action === "deleted"
              ? t("Accepting deletes it, with those changes.")
              : t("Accepting replaces those changes with the agent's version.")}{" "}
            {t("They stay in the file's history.")}
            {yours && (
              <SegmentedControl
                label={t("Which change to show")}
                value={showYours ? "yours" : "accepting"}
                options={[
                  { value: "accepting", label: t("What accepting does") },
                  { value: "yours", label: t("What changed since") },
                ]}
                onChange={(value) => setShowYours(value === "yours")}
                disabled={busy}
              />
            )}
          </Notice>
        )}
        {endings && !showYours && (
          <Notice>
            {t("Line endings change ({endings}) on every line; the lines below show only changes to the text.", {
              endings,
            })}
          </Notice>
        )}
        {proposal.binary ? (
          <Notice>{t("Binary files do not have a text diff.")}</Notice>
        ) : proposal.action === "renamed" ? (
          <p>
            {tx(proposal.update_links ? "<from/> → <to/>; links will follow." : "<from/> → <to/>.", {
              from: () => <code>{proposal.path}</code>,
              to: () => <code>{proposal.to_path}</code>,
            })}
          </p>
        ) : shown && rows ? (
          // biome-ignore lint/a11y/noNoninteractiveElementInteractions: a11y baseline
          // biome-ignore lint/a11y/noStaticElementInteractions: a11y baseline
          <div
            ref={diffBox}
            className="review-diff"
            onKeyDown={(event) => {
              if (event.altKey || event.metaKey || event.ctrlKey) return;
              if (event.key === "n" || event.key === "p") {
                event.preventDefault();
                goTo(event.key === "n" ? 1 : -1);
              }
            }}
          >
            {changeStarts.length > 1 && (
              <div className="review-diff-nav">
                <span>
                  {goingTo
                    ? t("Change {number} of {count}", { number: goingTo.change + 1, count: changeStarts.length })
                    : t("{count} changes", { count: changeStarts.length })}
                </span>
                <Button variant="secondary" onClick={() => goTo(-1)} title={t("Previous change (P)")}>
                  {t("Previous change")}
                </Button>
                <Button variant="secondary" onClick={() => goTo(1)} title={t("Next change (N)")}>
                  {t("Next change")}
                </Button>
              </div>
            )}
            <DiffView
              label={showYours ? t("Changes since proposal") : t("Proposed changes")}
              lines={rows.map((row) => {
                if (row.kind === "gap") {
                  return {
                    type: "context" as const,
                    text: "",
                    control: (
                      <button type="button" className="review-gap" onClick={() => openGap(row.start)}>
                        {row.changed
                          ? tn(row.count, "Show {count} more lines", "Show {count} more lines")
                          : tn(row.count, "Show {count} unchanged lines", "Show {count} unchanged lines")}
                      </button>
                    ),
                  };
                }
                const index = row.index;
                const line = shown[index];
                return {
                  type: line.op === "add" ? "add" : line.op === "del" ? "remove" : "context",
                  text: line.text || " ",
                  control:
                    !showYours && line.hunk !== null && (index === 0 || shown[index - 1].hunk !== line.hunk) ? (
                      <input
                        className="review-hunk"
                        type="checkbox"
                        checked={selectedHunks.has(line.hunk)}
                        disabled={busy || !!decision}
                        aria-label={t("Accept change {number}", { number: line.hunk + 1 })}
                        onChange={(event) =>
                          setSelectedHunks((previous) => {
                            const next = new Set(previous);
                            if (event.target.checked) next.add(line.hunk!);
                            else next.delete(line.hunk!);
                            return next;
                          })
                        }
                      />
                    ) : undefined,
                };
              })}
            />
          </div>
        ) : (
          !loadError && <Notice>{t("Loading comparison…")}</Notice>
        )}
        {rejecting && (
          <TextArea
            ref={reasonField}
            label={t("Tell the agent why (optional; it sees this when it checks its proposals)")}
            value={reason}
            rows={2}
            onChange={(event) => setReason(event.target.value)}
            placeholder={tc("example reason", "e.g. keep the old wording")}
            disabled={busy || !!decision}
          />
        )}
        {error && (
          <Notice tone="error">
            {error}
            {loadError && (
              <Button variant="secondary" onClick={() => setLoadTick((tick) => tick + 1)}>
                {t("Retry comparison")}
              </Button>
            )}
          </Notice>
        )}
      </Dialog>
    </DesignSystemScope>
  );
}
