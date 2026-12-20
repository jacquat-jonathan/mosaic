import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useUi, type Picker as PickerSpec, type PickerItem } from "../state/ui";
import { Button, Dialog, TextField } from "../design-system/components";
import { DesignSystemScope } from "./DesignSystemScope";
import "./searchOverlay.css";
import { fuzzyScore } from "./QuickSwitcher";
import { t } from "../i18n";

/** Fuzzy-filtered list in a modal: command palette, "Move to…" folder picker. */
export function Picker() {
  const picker = useUi((s) => s.picker);
  if (!picker) return null;
  return <PickerDialog key={picker.placeholder} spec={picker} />;
}

export function filterItems(items: PickerItem[], q: string): PickerItem[] {
  if (!q.trim()) return items;
  return items
    .map((it) => ({
      it,
      s: Math.max(
        fuzzyScore(q, it.label) * 2,
        fuzzyScore(q, `${it.detail ?? ""} ${it.label}`),
        it.english && it.english !== it.label ? fuzzyScore(q, it.english) * 2 : -1,
      ),
    }))
    .filter((r) => r.s >= 0)
    .sort((a, b) => b.s - a.s)
    .map((r) => r.it);
}

function PickerDialog({ spec }: { spec: PickerSpec }) {
  const close = () => useUi.getState().closePicker();
  const [q, setQ] = useState("");
  const [sel, setSel] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const listId = useId();

  const results = useMemo(() => filterItems(spec.items, q), [spec.items, q]);

  useEffect(() => {
    list.current?.querySelector(`[id="${listId}-${sel}"]`)?.scrollIntoView({ block: "nearest" });
  }, [sel, results, listId]);
  // Headings only while nothing is typed: a search ranks across groups.
  const grouped = !q.trim() && results.some((it) => it.group);
  const groups: { name: string; items: { it: PickerItem; i: number }[] }[] = [];
  results.forEach((it, i) => {
    const name = grouped ? (it.group ?? "") : "";
    const last = groups[groups.length - 1];
    if (last && last.name === name) last.items.push({ it, i });
    else groups.push({ name, items: [{ it, i }] });
  });
  const remove = (i: number) => {
    const item = results[i];
    if (!item?.removable || !spec.remove) return;
    close();
    spec.remove.run(item);
  };
  const option = (it: PickerItem, i: number) => {
    const button = (
      <button
        key={it.id}
        type="button"
        id={`${listId}-${i}`}
        tabIndex={-1}
        onMouseDown={(e) => e.preventDefault()}
        role="option"
        aria-selected={i === sel}
        className={i === sel ? "selected" : ""}
        onMouseEnter={() => setSel(i)}
        onClick={() => choose(i)}
      >
        <span className="search-overlay-main">
          <span className="search-overlay-name">{it.label}</span>
          {it.detail && <span className="search-overlay-detail">{it.detail}</span>}
        </span>
        {it.shortcut && <kbd className="search-overlay-kbd">{it.shortcut}</kbd>}
      </button>
    );
    if (!it.removable || !spec.remove) return button;
    return (
      <div key={it.id} className="search-overlay-row" role="none" onMouseEnter={() => setSel(i)}>
        {button}
        <button
          type="button"
          className="search-overlay-remove"
          tabIndex={-1}
          aria-label={spec.remove.label(it)}
          title={spec.remove.label(it)}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => remove(i)}
        >
          {t("Remove")}
        </button>
      </div>
    );
  };

  const choose = (i: number) => {
    const item = results[i];
    if (!item) return;
    close();
    spec.onPick(item);
  };

  return (
    <DesignSystemScope className="search-overlay-scope">
      <Dialog
        open
        title={spec.title ?? spec.placeholder}
        initialFocusRef={input}
        onClose={close}
        actions={<Button onClick={close}>{t("Cancel")}</Button>}
      >
        <TextField
          label={spec.title ?? spec.placeholder}
          role="combobox"
          aria-autocomplete="list"
          aria-expanded="true"
          aria-controls={listId}
          aria-activedescendant={results[sel] ? `${listId}-${sel}` : undefined}
          ref={input}
          value={q}
          placeholder={spec.placeholder}
          onChange={(e) => {
            setQ(e.target.value);
            setSel(0);
          }}
          onKeyDown={(e) => {
            // Escape is the dialog's: it closes only the topmost overlay.
            if (e.key === "ArrowDown") {
              e.preventDefault();
              setSel((s) => Math.max(0, Math.min(s + 1, results.length - 1)));
            } else if (e.key === "ArrowUp") {
              e.preventDefault();
              setSel((s) => Math.max(s - 1, 0));
            } else if (e.key === "Enter") {
              e.preventDefault();
              choose(sel);
            } else if ((e.key === "Backspace" || e.key === "Delete") && (e.metaKey || e.ctrlKey) && spec.remove) {
              if (!results[sel]?.removable) return;
              e.preventDefault();
              remove(sel);
            }
          }}
        />
        <div id={listId} className="search-overlay-results" ref={list} role="listbox" aria-label={t("Matches")}>
          {groups.map((group) =>
            group.name ? (
              <div key={`group:${group.name}`} role="group" aria-labelledby={`${listId}-g-${group.name}`}>
                <div id={`${listId}-g-${group.name}`} role="presentation" className="search-overlay-group">
                  {group.name}
                </div>
                {group.items.map(({ it, i }) => option(it, i))}
              </div>
            ) : (
              group.items.map(({ it, i }) => option(it, i))
            ),
          )}
          {results.length === 0 && <p className="search-overlay-empty">{t("No matches")}</p>}
        </div>
        {spec.hint && <div className="mds-hint">{spec.hint}</div>}
      </Dialog>
    </DesignSystemScope>
  );
}
