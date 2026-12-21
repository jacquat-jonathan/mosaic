import { useEffect, useId, useRef, useState } from "react";
import { Button, Dialog as SharedDialog, Notice, Select, TextField } from "../design-system/components";
import { DesignSystemScope } from "./DesignSystemScope";
import "./tagRenameDialog.css";
import { api } from "../ipc/api";
import { errorMessage, type TagCount, type TagRenamePreview } from "../ipc/types";
import { applyTagRename, previewText, useTagRename } from "../state/tagRename";
import { useVault } from "../state/vault";
import { t, tn } from "../i18n";

/** How long the name must stay as typed before the vault is asked what the rename would do. */
const PREVIEW_MS = 150;

/** What the vault said about one pair of names: the preview, or why there is none. */
type Checked = { key: string; preview?: TagRenamePreview; invalid?: string; problem?: string };

/** Rename a tag across the vault, or merge it into another: a name, what it would do, then do it. */
export function TagRenameDialog() {
  const request = useTagRename((s) => s.request);
  const root = useVault((s) => s.vault?.root);
  useEffect(() => {
    if (request && request.root !== root) useTagRename.setState({ request: null });
  }, [root, request]);
  return request && request.root === root ? (
    <Dialog key={`${request.root}:${request.tag}`} tag={request.tag} opener={request.opener} />
  ) : null;
}

function Dialog({ tag, opener }: { tag: string | null; opener: HTMLElement | null }) {
  const [tags, setTags] = useState<TagCount[] | null>(null);
  const [from, setFrom] = useState(tag ?? "");
  const [to, setTo] = useState(tag ?? "");
  const [checked, setChecked] = useState<Checked | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const select = useRef<HTMLSelectElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const returnFocus = useRef(opener);
  const formId = useId();
  const previewId = useId();
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const close = () => useTagRename.setState({ request: null });

  // The vault's tags, to choose from (and to say so when there are none).
  useEffect(() => {
    let live = true;
    api.tags().then(
      (list) => {
        if (live) setTags(list);
      },
      (cause) => {
        if (live) setFailure(errorMessage(cause));
      },
    );
    return () => {
      live = false;
    };
  }, []);
  // With a tag given, typing starts at once over its name; without, the tag is chosen first.
  useEffect(() => {
    if (tag === null) select.current?.focus();
    else {
      input.current?.focus();
      input.current?.select();
    }
  }, [tag]);

  const name = to.trim();
  const key = `${from}\n${name}`;
  // biome-ignore lint/correctness/useExhaustiveDependencies: `key` stands for `from` and `name`; `attempt` asks again
  useEffect(() => {
    if (!from || !name) return;
    let live = true;
    const timer = setTimeout(() => {
      api.previewTagRename(from, name).then(
        (preview) => {
          if (live) setChecked({ key, preview });
        },
        (cause) => {
          if (!live) return;
          const message = errorMessage(cause);
          // A name that can't be a tag belongs under the field; anything else is the vault's problem.
          setChecked(
            (cause as { code?: string }).code === "invalid" ? { key, invalid: message } : { key, problem: message },
          );
        },
      );
    }, PREVIEW_MS);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [key, attempt]);

  const current = checked?.key === key ? checked : null;
  const preview = current?.preview;
  const ready = !!preview && !preview.unchanged && (preview.files.length > 0 || preview.bookmarks > 0);
  const rename = async () => {
    if (!preview || !ready || busy) return;
    setBusy(true);
    setFailure(null);
    try {
      if (await applyTagRename(from, name, preview)) close();
    } catch (cause) {
      if (!mounted.current) return;
      // What the preview showed may no longer hold: say why, and ask the vault again.
      setFailure(errorMessage(cause));
      setChecked(null);
      setAttempt((value) => value + 1);
    } finally {
      if (mounted.current) setBusy(false);
    }
  };
  const line = !from
    ? t("Choose the tag to rename.")
    : !name
      ? t("Type the new name. A name already in use merges the two tags.")
      : !current
        ? t("Checking…")
        : (current.problem ?? (preview ? previewText(preview) : ""));
  return (
    <DesignSystemScope className="tag-rename-scope">
      <SharedDialog
        open
        title={t("Rename tag")}
        description={t("Every note that carries the tag gets the new name, in its properties and in its text.")}
        initialFocusRef={tag === null ? select : input}
        returnFocusRef={returnFocus}
        dismissible={!busy}
        onClose={close}
        actions={
          <>
            <Button disabled={busy} onClick={close}>
              {t("Cancel")}
            </Button>
            <Button variant="primary" type="submit" form={formId} disabled={!ready || busy}>
              {busy ? t("Renaming…") : preview?.merge ? t("Merge") : t("Rename")}
            </Button>
          </>
        }
      >
        <form
          id={formId}
          className="tag-rename-fields"
          onSubmit={(event) => {
            event.preventDefault();
            void rename();
          }}
        >
          {tags?.length === 0 ? (
            <Notice>{t("No tags yet. Add #tags to your notes.")}</Notice>
          ) : (
            <>
              <Select
                ref={select}
                label={t("Tag")}
                value={from}
                disabled={busy}
                onChange={(event) => {
                  setFrom(event.target.value);
                  // The new name starts as the tag's own, unless one was already typed.
                  if (!name || name === from) setTo(event.target.value);
                }}
              >
                <option value="">{tags ? t("Choose a tag…") : t("Loading tags…")}</option>
                {/* A tag given by the list is offered before the vault's tags arrive. */}
                {(tags ?? (tag === null ? [] : [{ tag, count: null }])).map((item) => (
                  <option key={item.tag} value={item.tag}>
                    {item.count === null
                      ? `#${item.tag}`
                      : tn(item.count, "#{tag} · {count} note", "#{tag} · {count} notes", { tag: item.tag })}
                  </option>
                ))}
              </Select>
              <TextField
                ref={input}
                label={t("New name")}
                value={to}
                disabled={busy}
                autoComplete="off"
                autoCapitalize="off"
                spellCheck={false}
                error={current?.invalid}
                aria-describedby={previewId}
                onChange={(event) => setTo(event.target.value)}
              />
              <p id={previewId} className="tag-rename-preview" role="status">
                {current?.invalid ? "" : line}
              </p>
            </>
          )}
          {failure && <Notice tone="error">{failure}</Notice>}
        </form>
      </SharedDialog>
    </DesignSystemScope>
  );
}
