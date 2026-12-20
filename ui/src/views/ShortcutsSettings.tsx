import { Fragment, useEffect, useId, useRef, useState } from "react";
import { Badge, Button, Notice } from "../design-system/components";
import { commands, formatKeys, keysFor, rebind, reservedBy, type Keys } from "../commands";
import { useSettings } from "../state/settings";
import { DesignSystemScope } from "./DesignSystemScope";
import "./shortcutsSettings.css";
import { CONTEXT, type MessageKey, msg, msgc, t } from "../i18n";

/** A command's label as shown (nothing for no command). */
const shownLabel = (label: MessageKey | undefined) => (label ? t(label) : undefined);

const TREE_KEYS: [string, MessageKey][] = [
  [msgc("keyboard key", "⌘-click"), msg("Add or remove a file from the selection")],
  [msgc("keyboard key", "⇧-click"), msg("Select a range")],
  [msgc("keyboard key", "⌥-click"), msg("Open in a new tab")],
  ["↵", msg("Rename the selected file")],
  ["⌘⌫", msg("Move the selection to the Trash")],
  ["⌘Z", msg("Undo the last move to the Trash")],
  ["⌘A", msg("Select everything visible")],
  [msgc("keyboard key", "esc"), msg("Clear the selection")],
];
/** The Calendar's own keys, with the focus in its grid or on one of its items. */
const CALENDAR_KEYS: [string, MessageKey][] = [
  ["← → ↑ ↓", msg("Move between days and hours (↑ from the first hour reaches the all-day row)")],
  [msgc("keyboard key", "home / end"), msg("First or last hour of the day; Monday or Friday in Month view")],
  [
    msgc("keyboard key", "page up / page down"),
    msg("Four hours earlier or later; the previous or next month in Month view"),
  ],
  ["T", msg("Go to today")],
  [
    msgc("keyboard key", "↵ or N"),
    msg("New event at the focused hour; in Month view ↵ opens the day and N starts an event on it"),
  ],
  ["⇧↑ / ⇧↓", msg("Stretch the selection before ↵, to set how long the event lasts")],
  [msgc("keyboard key", "tab"), msg("Go from the focused day to its events and work sessions")],
  ["⌥← / ⌥→", msg("Move the focused event or work session a day earlier or later")],
  ["⌥↑ / ⌥↓", msg("Move it 15 minutes earlier or later; a week in Month view")],
  ["⇧⌥↑ / ⇧⌥↓", msg("End it 15 minutes earlier or later")],
  ["↵", msg("Open the focused event or work session")],
  [msgc("keyboard key", "⌫ or delete"), msg("Delete it, after asking")],
  [msgc("keyboard key", "esc"), msg("Go back from an item to its day or hour")],
];
/** The Board's own keys, with the focus on a card. */
const BOARD_KEYS: [string, MessageKey][] = [
  ["↑ ↓", msg("Previous or next card of the column, then of the epic above or below")],
  ["← →", msg("Nearest card of the column to the left or right")],
  [msgc("keyboard key", "home / end"), msg("First or last card of the column")],
  [msgc("keyboard key", "↵ or space"), msg("Open the card")],
  ["⌥↑ / ⌥↓", msg("Move the card up or down in its column")],
  ["⌥← / ⌥→", msg("Move the card to the previous or next status")],
  ["⇧⌥↑ / ⇧⌥↓", msg("Move the card to the epic above or below")],
  ["S", msg("Schedule the card: pick a day and time for a work session (also on a task in the Calendar's Open tasks)")],
  ["⇧F10", msg("Open the card's menu")],
];
const KEY_TABLES = [
  { id: "tree", title: msg("In the file tree"), label: msg("File tree shortcuts"), keys: TREE_KEYS },
  { id: "calendar", title: msg("In the Calendar"), label: msg("Calendar shortcuts"), keys: CALENDAR_KEYS },
  { id: "board", title: msg("On the Board"), label: msg("Board shortcuts"), keys: BOARD_KEYS },
];
export function ShortcutsSettings() {
  const custom = useSettings((state) => state.shortcuts);
  const set = useSettings((state) => state.set);
  const [recording, setRecording] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [restoreFocus, setRestoreFocus] = useState(false);
  const firstButton = useRef<HTMLButtonElement>(null);
  const hintId = useId();
  useEffect(() => {
    if (restoreFocus) {
      firstButton.current?.focus();
      setRestoreFocus(false);
    }
  }, [restoreFocus]);
  useEffect(() => {
    if (!recording) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Tab") {
        setRecording(null);
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      if (["Meta", "Shift", "Alt", "Control"].includes(event.key)) return;
      if (event.key === "Escape") return setRecording(null);
      if (event.key === "Backspace" && !event.metaKey) {
        set("shortcuts", rebind(recording, null).shortcuts);
        setNote(null);
        return setRecording(null);
      }
      if (!event.metaKey || event.ctrlKey)
        return setNote(t("Shortcuts start with ⌘ (add ⇧ or ⌥ if you like). Esc cancels, ⌫ removes the shortcut."));
      // The character typed, for the label, when no ⇧ or ⌥ changes it (a Swiss "ö" rather than ";").
      const typed =
        !event.shiftKey && !event.altKey && [...event.key].length === 1 && event.key.trim()
          ? event.key.toUpperCase()
          : "";
      const keys: Keys = {
        code: event.code,
        meta: true,
        shift: event.shiftKey || undefined,
        alt: event.altKey || undefined,
        ...(typed && typed !== formatKeys({ code: event.code }) ? { key: typed } : {}),
      };
      const reserved = reservedBy(keys);
      if (reserved)
        return setNote(
          t("{keys} is used for {reserved} everywhere on the Mac, so it can't be a shortcut here. Try another.", {
            keys: formatKeys(keys),
            reserved,
          }),
        );
      const { shortcuts, tookFrom } = rebind(recording, keys);
      set("shortcuts", shortcuts);
      setNote(
        tookFrom
          ? t("{keys} was used by “{tookFrom}”, which now has no shortcut.", { keys: formatKeys(keys), tookFrom })
          : null,
      );
      setRecording(null);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [recording, set]);
  return (
    <DesignSystemScope className="shortcut-settings" role="group" aria-label={t("Shortcut preferences")}>
      <p className="mds-hint shortcut-settings-note">
        {t("Choose a shortcut, then press the new keys. Every command can have one.")}
      </p>
      <p id={hintId} className="mds-hint shortcut-settings-note">
        {t("Use ⌘ with optional ⇧ or ⌥. Esc cancels, ⌫ removes a binding, and Tab leaves capture.")}
      </p>
      {recording && (
        <Notice>
          {t("Recording a shortcut for {shownLabel}. Press the new keys.", {
            shownLabel: shownLabel(commands().find((command) => command.id === recording)?.label),
          })}
        </Notice>
      )}
      {note && <Notice tone="warning">{note}</Notice>}
      <table className="shortcut-settings-table" aria-label={t("Command shortcuts")}>
        <thead>
          <tr>
            <th scope="col">{t("Command")}</th>
            <th scope="col">{t("Shortcut")}</th>
          </tr>
        </thead>
        <tbody>
          {commands().map((command, index) => {
            const keys = keysFor(command),
              changed = custom[command.id] !== undefined;
            return (
              <tr key={command.id}>
                <th scope="row">{t(command.label)}</th>
                <td>
                  <Button
                    ref={index === 0 ? firstButton : undefined}
                    variant="secondary"
                    className="shortcut-binding"
                    aria-label={t("Change shortcut for {command}", { command: t(command.label) })}
                    aria-pressed={recording === command.id}
                    aria-describedby={hintId}
                    data-recording={recording === command.id || undefined}
                    data-custom={changed || undefined}
                    onBlur={() => setRecording((current) => (current === command.id ? null : current))}
                    onClick={(event) => {
                      event.currentTarget.focus({ preventScroll: true });
                      setNote(null);
                      setRecording(recording === command.id ? null : command.id);
                    }}
                  >
                    {recording === command.id ? t("Press keys…") : keys ? <kbd>{formatKeys(keys)}</kbd> : t("None")}
                  </Button>
                  {changed && <Badge>{t("Custom")}</Badge>}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {Object.keys(custom).length > 0 && (
        <Button
          variant="secondary"
          className="shortcut-reset"
          onClick={() => {
            setRecording(null);
            setNote(null);
            set("shortcuts", {});
            setRestoreFocus(true);
          }}
        >
          {t("Reset all shortcuts")}
        </Button>
      )}
      {KEY_TABLES.map((table) => (
        <Fragment key={table.id}>
          <h3>{t(table.title)}</h3>
          <table className="shortcut-settings-table" aria-label={t(table.label)}>
            <tbody>
              {table.keys.map(([keys, label]) => (
                <tr key={keys}>
                  <th scope="row">{t(label)}</th>
                  <td>
                    <kbd>{keys.includes(CONTEXT) ? t(keys as MessageKey) : keys}</kbd>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </Fragment>
      ))}
      <p className="mds-hint shortcut-settings-note">
        {t("Every command, with or without a shortcut, is in the command palette (⌘P).")}
      </p>
    </DesignSystemScope>
  );
}
