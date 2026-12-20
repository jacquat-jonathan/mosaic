import { useEffect, useMemo, useState } from "react";
import type { LanguageSupport } from "@codemirror/language";
import { languages } from "@codemirror/language-data";
import { CodeMirror } from "../editor/CodeMirror";
import { codeExtensions } from "../editor/setup";
import { useWorkspace } from "../state/workspace";
import type { Buffer } from "../state/buffers";
import { LARGE_FILE_BYTES } from "./largeFile";
import { lineNumbers } from "@codemirror/view";
import { Notice } from "../design-system/components";
import { DesignSystemScope } from "../views/DesignSystemScope";
import "./sourceControls.css";
import "./documentStates.css";
import { useSettings } from "../state/settings";
import { t } from "../i18n";

/** Loads the CodeMirror language for a file name (bundled locally, loaded on demand). */
function useLanguage(path: string): LanguageSupport | null | undefined {
  const [lang, setLang] = useState<LanguageSupport | null | undefined>(undefined);
  useEffect(() => {
    let live = true;
    setLang(undefined);
    const name = path.split("/").pop() ?? path;
    const desc = languages.find(
      (l) => l.extensions.some((e) => name.toLowerCase().endsWith(`.${e}`)) || l.filename?.test(name),
    );
    if (!desc) setLang(null);
    else
      desc.load().then(
        (l) => live && setLang(l),
        () => live && setLang(null),
      );
    return () => {
      live = false;
    };
  }, [path]);
  return lang;
}

/** Syntax-highlighted editor for code, JSON, YAML, plain text and HTML source. */
export function CodeEditor({
  buffer,
  wrap,
  readOnly: viewOnly,
}: {
  buffer: Buffer;
  wrap?: boolean;
  readOnly?: boolean;
}) {
  const path = buffer.path;
  const lang = useLanguage(path);
  const large = (buffer.content?.length ?? 0) > LARGE_FILE_BYTES;
  const readOnly = large || !!viewOnly;
  const numbers = useSettings((s) => s.sourceLineNumbers);
  const extensions = useMemo(
    () =>
      lang === undefined
        ? null
        : [
            codeExtensions(lang, (t, v) => useWorkspace.getState().edit(path, t, v), readOnly, wrap),
            numbers ? lineNumbers() : [],
          ],
    [lang, path, readOnly, wrap, numbers],
  );
  if (!extensions)
    return (
      <DesignSystemScope className="document-state">
        <Notice>{t("Loading source editor…")}</Notice>
      </DesignSystemScope>
    );
  return (
    <DesignSystemScope
      className="code-scroll source-editor-controls"
      role="region"
      aria-label={t("Source editor controls")}
    >
      {large ? (
        <Notice tone="warning">{t("This file is larger than 5 MB and opened read-only.")}</Notice>
      ) : (
        viewOnly && <Notice>{t("Hidden files are view-only in Mosaic.")}</Notice>
      )}
      <CodeMirror
        className="code-editor"
        doc={buffer.content ?? ""}
        version={buffer.version}
        editedBy={buffer.editedBy}
        extensions={extensions}
      />
    </DesignSystemScope>
  );
}
