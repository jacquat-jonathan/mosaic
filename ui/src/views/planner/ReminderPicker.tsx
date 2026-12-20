import { Bell, BellOff, BellPlus } from "lucide-react";
import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { Button, IconButton } from "../../design-system/components";
import { DismissScope, useDismissLayer } from "../../design-system/dismiss";
import {
  formatReminder,
  localInputValue,
  reminderDue,
  reminderPresets,
  storedReminder,
} from "../../notifications/reminders";
import "./reminderPicker.css";
import { t, tx } from "../../i18n";

/** The small bell and time shown on a to-do or a Board card that has a reminder. */
export function ReminderChip({ remindAt, now = new Date() }: { remindAt: string | null; now?: Date }) {
  if (!remindAt) return null;
  const due = reminderDue(remindAt, now);
  const text = formatReminder(remindAt, now);
  return (
    <span
      className="reminder-chip"
      data-due={due || undefined}
      title={due ? t("Reminder was due {text}", { text }) : t("Reminder {text}", { text })}
    >
      <Bell size={12} aria-hidden="true" />
      {tx(
        "<span>Reminder </span>{text}",
        { span: (text) => <span className="reminder-sr-only">{text}</span> },
        { text },
      )}
    </span>
  );
}

/**
 * Sets, changes or removes a reminder: quick choices, a date and time of your own, or Remove. The
 * choice goes to `onChange` as a stored time (UTC RFC 3339), or `null` to remove it.
 */
export function ReminderPicker({
  remindAt,
  title,
  disabled,
  onChange,
  variant = "icon",
  align = "end",
}: {
  remindAt: string | null;
  /** What the reminder is for, used in the accessible labels. */
  title: string;
  disabled?: boolean;
  onChange(next: string | null): unknown;
  /** `icon`: a bell button (to-do rows). `field`: a button showing the time (task editor). */
  variant?: "icon" | "field";
  align?: "start" | "end";
}) {
  const [open, setOpen] = useState(false),
    [now, setNow] = useState(() => new Date()),
    [custom, setCustom] = useState("");
  const anchor = useRef<HTMLDivElement>(null),
    trigger = useRef<HTMLButtonElement>(null),
    panel = useRef<HTMLDivElement>(null);
  const id = useId();
  const close = (focusTrigger: boolean) => {
    setOpen(false);
    if (focusTrigger) trigger.current?.focus();
  };
  const layer = useDismissLayer({
    open,
    inside: () => [anchor.current],
    onDismiss: (reason) => close(reason === "escape"),
  });
  useEffect(() => {
    if (!open) return;
    panel.current?.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus({ preventScroll: true });
    panel.current?.scrollIntoView?.({ block: "nearest" });
  }, [open]);
  const show = () => {
    const at = new Date();
    setNow(at);
    const presets = reminderPresets(at);
    setCustom(localInputValue(remindAt ? new Date(remindAt) : presets[presets.length - 2].at));
    setOpen(true);
  };
  const choose = (value: string | null) => {
    close(true);
    void onChange(value);
  };
  const customValue = storedReminder(custom);
  const navigate = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!["ArrowDown", "ArrowUp"].includes(event.key) || (event.target as HTMLElement).tagName === "INPUT") return;
    event.preventDefault();
    const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>(".reminder-option:not(:disabled)")];
    const current = buttons.indexOf(document.activeElement as HTMLButtonElement);
    const next = (current + (event.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length;
    buttons[next]?.focus();
  };
  const label = remindAt ? t("Change reminder for {title}", { title }) : t("Set a reminder for {title}", { title });
  return (
    <div ref={anchor} className="reminder-anchor" data-variant={variant}>
      {variant === "icon" ? (
        <IconButton
          ref={trigger}
          label={label}
          title={
            remindAt
              ? t("Reminder {formatReminder}", { formatReminder: formatReminder(remindAt) })
              : t("Set a reminder")
          }
          aria-haspopup="dialog"
          aria-expanded={open}
          aria-controls={open ? id : undefined}
          disabled={disabled}
          data-active={!!remindAt || undefined}
          onClick={() => (open ? close(false) : show())}
        >
          {remindAt ? <Bell size={15} aria-hidden="true" /> : <BellPlus size={15} aria-hidden="true" />}
        </IconButton>
      ) : (
        <Button
          ref={trigger}
          variant="secondary"
          className="reminder-field"
          aria-label={
            remindAt
              ? t("Reminder: {formatReminder}. Change it", { formatReminder: formatReminder(remindAt) })
              : t("Add reminder for {title}", { title })
          }
          aria-haspopup="dialog"
          aria-expanded={open}
          aria-controls={open ? id : undefined}
          disabled={disabled}
          data-due={(remindAt && reminderDue(remindAt)) || undefined}
          onClick={() => (open ? close(false) : show())}
        >
          {remindAt ? <Bell size={15} aria-hidden="true" /> : <BellPlus size={15} aria-hidden="true" />}
          <span>{remindAt ? formatReminder(remindAt) : t("Add reminder")}</span>
        </Button>
      )}
      {open && (
        <DismissScope layer={layer}>
          {/** biome-ignore lint/a11y/noNoninteractiveElementInteractions: a11y baseline */}
          <div
            ref={panel}
            id={id}
            role="dialog"
            aria-label={t("Reminder for {title}", { title })}
            className="reminder-popover"
            data-align={align}
            onKeyDown={navigate}
          >
            <p className="reminder-heading">{t("Remind me")}</p>
            <div className="reminder-options">
              {reminderPresets(now).map((preset) => (
                <button
                  key={preset.id}
                  type="button"
                  className="reminder-option"
                  onClick={() => choose(storedReminder(preset.at))}
                >
                  <span>{preset.label}</span>
                  <span className="reminder-when">{formatReminder(preset.at, now)}</span>
                </button>
              ))}
            </div>
            <form
              className="reminder-custom"
              onSubmit={(event) => {
                event.preventDefault();
                if (customValue) choose(customValue);
              }}
            >
              <label htmlFor={`${id}-custom`}>{t("Pick a date and time")}</label>
              <div>
                <input
                  id={`${id}-custom`}
                  className="mds-input"
                  type="datetime-local"
                  value={custom}
                  onChange={(event) => setCustom(event.target.value)}
                />
                <Button type="submit" variant="primary" disabled={!customValue}>
                  {t("Set")}
                </Button>
              </div>
            </form>
            {remindAt && (
              <button type="button" className="reminder-option reminder-remove" onClick={() => choose(null)}>
                <BellOff size={14} aria-hidden="true" />
                <span>{t("Remove reminder")}</span>
              </button>
            )}
          </div>
        </DismissScope>
      )}
    </div>
  );
}
