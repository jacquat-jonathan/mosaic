import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { CaseSensitive, Regex, WholeWord } from "lucide-react";
import { errorMessage, isCoreError, type ReplaceFile, type ReplaceMatch } from "../ipc/types";
import {
  amount,
  applyReplace,
  filesCount,
  notesCount,
  previewReplace,
  replaceQueryOf,
  replacementsCount,
  selectionOf,
  useReplace,
  type ReplaceFound,
} from "../state/replace";
import { useSettledRevision } from "../state/settledRevision";
import { skippedText } from "../state/tagRename";
import { useUi } from "../state/ui";
import { useVault } from "../state/vault";
import { useWorkspace } from "../state/workspace";
import { Badge, Button, Dialog, IconButton, Notice, TextField } from "../design-system/components";
import { focusRow, nearEnd, rowFor, rowsOf } from "./longList";
import "./replacePanel.css";
import { t, tc, tn } from "../i18n";

/** A row of the preview: a file, or one change in it. The list is flat, one row after another. */
export type ReplaceRow =
  | { kind: "file"; key: string; file: ReplaceFile; chosen: number }
  | { kind: "match"; key: string; file: ReplaceFile; match: ReplaceMatch; chosen: boolean };

/** The preview as rows: each file, then its changes. `off` holds the changes opted out, by file. */
export function replaceRows(files: ReplaceFile[], off: ReadonlyMap<string, ReadonlySet<number>>): ReplaceRow[] {
  const rows: ReplaceRow[] = [];
  for (const file of files) {
    const out = off.get(file.path);
    rows.push({ kind: "file", key: file.path, file, chosen: file.matches.length - (out?.size ?? 0) });
    for (const match of file.matches)
      rows.push({ kind: "match", key: `${file.path}\n${match.index}`, file, match, chosen: !out?.has(match.index) });
  }
  return rows;
}

/** Rows drawn at first, and how many more each time the list is scrolled near its end. */
const ROWS_STEP = 300;
/** How long typing must pause before the vault is searched. */
const TYPING_MS = 250;

type RowActions = {
  toggle: (file: ReplaceFile, indexes: number[], on: boolean) => void;
  open: (path: string, newTab: boolean) => void;
};

type RowProps = {
  row: ReplaceRow;
  /** Its place among all the rows, drawn or not, for what a screen reader says ("12 of 340"). */
  position: number;
  size: number;
  busy: boolean;
  actions: { current: RowActions };
};

/** One row of the preview, drawn again only when what it shows changes. */
const ReplaceRowView = memo(function ReplaceRowView({ row, position, size, busy, actions }: RowProps) {
  const place = { "aria-posinset": position, "aria-setsize": size };
  if (row.kind === "file")
    return (
      <div role="listitem" className="replace-file" {...place}>
        <input
          type="checkbox"
          aria-label={`${row.file.path}: ${replacementsCount(row.file.matches.length)}`}
          checked={row.chosen === row.file.matches.length}
          ref={(box) => {
            if (box) box.indeterminate = row.chosen > 0 && row.chosen < row.file.matches.length;
          }}
          disabled={busy}
          onChange={(event) =>
            actions.current.toggle(
              row.file,
              row.file.matches.map((match) => match.index),
              event.target.checked,
            )
          }
        />
        <Button
          className="replace-file-name"
          title={row.file.path}
          onClick={(event) => actions.current.open(row.file.path, event.metaKey)}
        >
          {row.file.path}
        </Button>
        <Badge>
          {row.chosen < row.file.matches.length
            ? t("{chosen} of {total}", { chosen: row.chosen, total: row.file.matches.length })
            : row.file.matches.length}
        </Badge>
      </div>
    );
  return (
    <label role="listitem" className="replace-match" data-off={!row.chosen || undefined} {...place}>
      <input
        type="checkbox"
        aria-label={
          row.match.replacement === ""
            ? t("Line {line}: remove {quoted}", { line: row.match.line, quoted: quoted(row.match.matched) })
            : t("Line {line}: {quoted} becomes {quoted2}", {
                line: row.match.line,
                quoted: quoted(row.match.matched),
                quoted2: quoted(row.match.replacement),
              })
        }
        checked={row.chosen}
        disabled={busy}
        onChange={(event) => actions.current.toggle(row.file, [row.match.index], event.target.checked)}
      />
      <span className="replace-line">{row.match.line}</span>
      <span className="replace-text">
        {row.match.before}
        <del>{oneLine(row.match.matched)}</del>
        {row.match.replacement !== "" && <ins>{oneLine(row.match.replacement)}</ins>}
        {row.match.after}
      </span>
    </label>
  );
}, same);

/** A row is the same when its file, box and place are: `replaceRows` makes new row objects each time. */
function same(a: RowProps, b: RowProps) {
  return (
    a.row.key === b.row.key &&
    a.row.file === b.row.file &&
    a.row.chosen === b.row.chosen &&
    a.position === b.position &&
    a.size === b.size &&
    a.busy === b.busy
  );
}

const oneLine = (text: string) => text.replace(/\r/g, "").replace(/\n/g, "↵");
const quoted = (text: string) => `“${oneLine(text)}”`;

/**
 * The replace part of the search panel: what to put in place of the search field's text, how to
 * match it, every change it would make with a checkbox each, and the button that makes them.
 */
export function ReplacePanel({ query, root }: { query: string; root: string | undefined }) {
  const replace = useReplace((s) => s.replace),
    matchCase = useReplace((s) => s.matchCase),
    wholeWord = useReplace((s) => s.wholeWord),
    regex = useReplace((s) => s.regex);
  const revision = useSettledRevision();
  const request = useMemo(
    () => replaceQueryOf(query, { replace, matchCase, wholeWord, regex }),
    [query, replace, matchCase, wholeWord, regex],
  );
  const [found, setFound] = useState<ReplaceFound | null>(null);
  const [off, setOff] = useState<ReadonlyMap<string, ReadonlySet<number>>>(new Map());
  const [searching, setSearching] = useState(false);
  const [stopped, setStopped] = useState(false);
  const [invalid, setInvalid] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [rowsShown, setRowsShown] = useState(ROWS_STEP);
  /** The row to focus once the rows asked for by moving past the last one are drawn. */
  const pendingFocus = useRef<number | null>(null);
  const list = useRef<HTMLDivElement>(null);
  const [confirming, setConfirming] = useState(false);
  const [applying, setApplying] = useState<{ done: number; of: number } | null>(null);
  const busy = applying !== null;
  const mounted = useRef(true);
  const run = useRef<{ live: boolean } | null>(null);
  const halt = useRef(false);
  const field = useRef<HTMLInputElement>(null);
  const start = useRef<HTMLButtonElement>(null);
  /** The preview on screen, for what a refresh carries over. */
  const before = useRef<ReplaceFound | null>(null);
  before.current = found;
  /** The replace whose search the person stopped: a change in the vault doesn't start it again. */
  const stoppedAt = useRef<string | null>(null);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  /** The replace the shown preview answers: a change in the vault refreshes it in place. */
  const shown = useRef<string | null>(null);
  useEffect(() => {
    if (busy) return;
    const key = JSON.stringify([request, root, attempt]);
    const refresh = shown.current === key;
    shown.current = key;
    if (!refresh) {
      setFound(null);
      setOff(new Map());
      setInvalid(null);
      setProblem(null);
      setRowsShown(ROWS_STEP);
    }
    if (refresh && stoppedAt.current === key) return;
    stoppedAt.current = null;
    setStopped(false);
    if (!request.find) {
      setSearching(false);
      return;
    }
    const token = { live: true };
    run.current = token;
    setSearching(true);
    const timer = setTimeout(
      async () => {
        let latest: ReplaceFound | null = null;
        try {
          await previewReplace(
            request,
            () => token.live,
            (next) => {
              latest = next;
              // A new search fills in as it goes; a refresh swaps the list once it is whole.
              if (!refresh) setFound(next);
            },
          );
          if (!token.live) return;
          if (refresh && latest) {
            const whole: ReplaceFound = latest;
            setFound(whole);
            // Opt-outs stay with the files that are as they were; a changed file starts over.
            const same = new Set(whole.files.map((file) => `${file.path}\n${file.hash}`));
            const earlier = before.current?.files ?? [];
            setOff((out) => {
              const kept = new Map<string, ReadonlySet<number>>();
              for (const file of earlier) {
                const mine = out.get(file.path);
                if (mine && same.has(`${file.path}\n${file.hash}`)) kept.set(file.path, mine);
              }
              return kept;
            });
          }
          setInvalid(null);
          setProblem(null);
        } catch (cause) {
          if (!token.live) return;
          setFound(null);
          if (isCoreError(cause) && cause.code === "invalid") setInvalid(cause.message);
          else setProblem(errorMessage(cause));
        } finally {
          if (token.live) setSearching(false);
        }
      },
      refresh ? 0 : TYPING_MS,
    );
    return () => {
      token.live = false;
      clearTimeout(timer);
    };
  }, [request, root, revision, attempt, busy]);

  const rows = useMemo(() => replaceRows(found?.files ?? [], off), [found, off]);
  const drawn = Math.min(rowsShown, rows.length);
  useLayoutEffect(() => {
    const want = pendingFocus.current;
    if (want === null || !list.current) return;
    pendingFocus.current = null;
    const shown = rowsOf(list.current, null).rows;
    focusRow(shown[Math.min(want, shown.length - 1)], "input");
  }, [drawn]);
  const selection = useMemo(() => selectionOf(found?.files ?? [], off), [found, off]);
  const changes = found?.files.reduce((sum, file) => sum + file.matches.length, 0) ?? 0;
  const chosen = selection.reduce((sum, file) => sum + file.matches.length, 0);
  const removing = replace === "";
  const ready = !!found && (found.done || stopped) && !searching && !busy && chosen > 0;

  /** Opt-outs live in `off`, not in the rows, so a row not drawn yet keeps its box's state. */
  const toggle = (file: ReplaceFile, indexes: number[], on: boolean) =>
    setOff((before) => {
      const next = new Map(before);
      const out = new Set(before.get(file.path));
      for (const index of indexes) {
        if (on) out.delete(index);
        else out.add(index);
      }
      if (out.size) next.set(file.path, out);
      else next.delete(file.path);
      return next;
    });
  const all = (on: boolean) =>
    setOff(
      on
        ? new Map()
        : new Map((found?.files ?? []).map((file) => [file.path, new Set(file.matches.map((m) => m.index))])),
    );
  const open = (path: string, newTab: boolean) => {
    if (useVault.getState().vault?.root !== root) return;
    useWorkspace
      .getState()
      .open(path, { newTab })
      .catch((cause) => {
        if (mounted.current) setProblem(errorMessage(cause));
      });
  };
  // The rows take these through a ref, so a row that didn't change isn't drawn again.
  const actions = useRef<RowActions>({ toggle, open });
  actions.current = { toggle, open };
  const stopSearch = () => {
    if (run.current) run.current.live = false;
    stoppedAt.current = shown.current;
    setSearching(false);
    setStopped(true);
  };
  const apply = async () => {
    setConfirming(false);
    halt.current = false;
    setApplying({ done: 0, of: selection.length });
    try {
      await applyReplace(
        request,
        selection,
        (done, of) => {
          if (mounted.current) setApplying({ done, of });
        },
        () => halt.current,
      );
    } catch (cause) {
      // Said where the replace's own outcome is said: the list below is about to be made again.
      useUi.getState().showMessage({ text: errorMessage(cause), tone: "error" });
    } finally {
      if (mounted.current) {
        setApplying(null);
        // What is left (changes opted out, files skipped) is looked up again.
        setAttempt((value) => value + 1);
        requestAnimationFrame(() => {
          if (document.activeElement === document.body) field.current?.focus({ preventScroll: true });
        });
      }
    }
  };

  // How far a search or a replace has got, shown beside the status but not part of it: the status
  // is read out when it changes, which is at the start and the end, not at every page or batch.
  const progress = busy
    ? ` ${t("{done} of {notes}", { done: amount(applying.done), notes: notesCount(applying.of) })}`
    : request.find && !invalid && !problem && found && searching && !found.done
      ? ` ${t("{done} of {files}", { done: amount(found.searched), files: filesCount(found.total) })}`
      : "";
  const summary = busy
    ? t("Replacing…")
    : !request.find
      ? t("Type the text to find above.")
      : invalid || problem
        ? ""
        : !found || (searching && !found.done)
          ? t("Looking for matches…")
          : !changes
            ? stopped
              ? t("Stopped after {searched} of {files}. No matches so far.", {
                  searched: amount(found.searched),
                  files: filesCount(found.total),
                })
              : t("No matches.")
            : t("{replacements} in {notes}", {
                replacements: replacementsCount(changes),
                notes: notesCount(found.files.length),
              }) +
              (chosen < changes ? ` · ${t("{number} selected", { number: amount(chosen) })}` : "") +
              (stopped
                ? ` · ${tc("replace status", "stopped after {searched} of {files}", {
                    searched: amount(found.searched),
                    files: filesCount(found.total),
                  })}`
                : "");
  const left = found ? skippedText(found.skipped, "present") : "";
  return (
    <>
      <div className="replace-controls">
        <TextField
          ref={field}
          label={t("Replace with")}
          hint={
            regex
              ? tc("regular expression hint", "$1 puts a group back, \\n starts a new line.")
              : t("Leave it empty to remove each match.")
          }
          value={replace}
          disabled={busy}
          autoComplete="off"
          autoCapitalize="off"
          spellCheck={false}
          onChange={(event) => useReplace.setState({ replace: event.target.value })}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.nativeEvent.isComposing && ready) {
              event.preventDefault();
              setConfirming(true);
            }
          }}
        />
        <div className="replace-options" role="group" aria-label={t("How to match")}>
          <IconButton
            label={t("Match case")}
            aria-pressed={matchCase}
            disabled={busy}
            onClick={() => useReplace.setState({ matchCase: !matchCase })}
          >
            <CaseSensitive aria-hidden="true" />
          </IconButton>
          <IconButton
            label={t("Whole word")}
            aria-pressed={wholeWord}
            disabled={busy}
            onClick={() => useReplace.setState({ wholeWord: !wholeWord })}
          >
            <WholeWord aria-hidden="true" />
          </IconButton>
          <IconButton
            label={t("Regular expression")}
            aria-pressed={regex}
            disabled={busy}
            onClick={() => useReplace.setState({ regex: !regex })}
          >
            <Regex aria-hidden="true" />
          </IconButton>
        </div>
      </div>
      {invalid && (
        <p className="mds-field-error replace-invalid" role="alert">
          {invalid}
        </p>
      )}
      {problem && (
        <Notice tone="error">
          {problem}
          <Button variant="secondary" onClick={() => setAttempt((value) => value + 1)}>
            {t("Search again")}
          </Button>
        </Notice>
      )}
      <div className="replace-summary">
        <p className="mds-hint">
          <span role="status">{summary}</span>
          {progress}
        </p>
        {searching && found && !found.done && <Button onClick={stopSearch}>{t("Stop")}</Button>}
        {stopped && !busy && <Button onClick={() => setAttempt((value) => value + 1)}>{t("Search again")}</Button>}
        {busy && (
          <Button
            onClick={() => {
              halt.current = true;
            }}
          >
            {t("Stop")}
          </Button>
        )}
      </div>
      {found?.capped && (
        <Notice>
          {t(
            "Too many matches to list at once. These are the first {changes}; one replace makes at most that many. Replace them and the next ones are listed, or narrow the search.",
            { changes: amount(changes) },
          )}
        </Notice>
      )}
      {(left || (found?.unsearched ?? 0) > 0) && (
        <p className="mds-hint replace-left">
          {left}
          {left && found?.unsearched ? " " : ""}
          {found?.unsearched
            ? tn(
                found.unsearched,
                "1 file was not searched (over 2 MB, or not text).",
                "{count} files were not searched (over 2 MB, or not text).",
                { count: amount(found.unsearched) },
              )
            : ""}
        </p>
      )}
      {changes > 0 && (
        <div className="replace-apply">
          <label className="replace-all">
            <input
              type="checkbox"
              checked={chosen === changes}
              ref={(box) => {
                if (box) box.indeterminate = chosen > 0 && chosen < changes;
              }}
              disabled={busy}
              onChange={(event) => all(event.target.checked)}
            />
            {t("All")}
          </label>
          <Button ref={start} variant="primary" disabled={!ready} onClick={() => setConfirming(true)}>
            {removing
              ? t("Remove {number} in {notes}…", { number: amount(chosen), notes: notesCount(selection.length) })
              : t("Replace {number} in {notes}…", { number: amount(chosen), notes: notesCount(selection.length) })}
          </Button>
        </div>
      )}
      {/** biome-ignore lint/a11y/noNoninteractiveElementInteractions: a11y baseline */}
      <div
        className="search-results replace-results"
        role="list"
        aria-label={t("Replacements")}
        ref={list}
        onScroll={(event) => {
          if (drawn < rows.length && nearEnd(event.currentTarget)) setRowsShown(drawn + ROWS_STEP);
        }}
        onKeyDown={(event) => {
          const { rows: shown, at } = rowsOf(event.currentTarget, event.target);
          const next =
            at < 0 || event.metaKey || event.ctrlKey || event.altKey ? null : rowFor(event.key, at, shown.length);
          if (next === null) return;
          event.preventDefault();
          if (next >= shown.length && drawn < rows.length) {
            pendingFocus.current = next;
            setRowsShown(drawn + ROWS_STEP);
          } else focusRow(shown[Math.max(0, Math.min(next, shown.length - 1))], "input");
        }}
      >
        {rows.slice(0, drawn).map((row, index) => (
          <ReplaceRowView
            key={row.key}
            row={row}
            position={index + 1}
            size={rows.length}
            busy={busy}
            actions={actions}
          />
        ))}
      </div>
      {confirming && (
        <Dialog
          open
          title={
            removing
              ? t("Remove in {notes}?", { notes: notesCount(selection.length) })
              : t("Replace in {notes}?", { notes: notesCount(selection.length) })
          }
          description={
            (removing
              ? tn(
                  chosen,
                  "Removes {find} once in {notes}. Nothing is put in its place.",
                  "Removes {find} {count} times in {notes}. Nothing is put in its place.",
                  { count: amount(chosen), find: quoted(request.find), notes: notesCount(selection.length) },
                )
              : tn(
                  chosen,
                  "Replaces {find} with {replacement} once in {notes}.",
                  "Replaces {find} with {replacement} {count} times in {notes}.",
                  {
                    count: amount(chosen),
                    find: quoted(request.find),
                    replacement: quoted(replace),
                    notes: notesCount(selection.length),
                  },
                )) +
            " " +
            t("A note that changed since this list was made is left as it is. Undo puts every note back.")
          }
          returnFocusRef={start}
          onClose={() => setConfirming(false)}
          actions={
            <>
              <Button onClick={() => setConfirming(false)}>{t("Cancel")}</Button>
              <Button variant="primary" onClick={() => void apply()}>
                {removing ? t("Remove") : t("Replace")}
              </Button>
            </>
          }
        />
      )}
    </>
  );
}
