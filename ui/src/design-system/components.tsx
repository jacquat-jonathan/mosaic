import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  cloneElement,
  type ComponentPropsWithRef,
  type HTMLAttributes,
  type ReactNode,
  type ReactElement,
  type RefObject,
} from "react";
import { ChevronDown, X } from "lucide-react";
import { DismissScope, dismissOnEscape, isTopDismissLayer, useDismissLayer } from "./dismiss";
import { type MessageKey, msg, t, msgc } from "../i18n";

const classes = (...values: (string | undefined | false)[]) => values.filter(Boolean).join(" ");

export type ButtonProps = ComponentPropsWithRef<"button"> & {
  variant?: "quiet" | "secondary" | "primary" | "danger" | "danger-primary";
};

export function Button({ variant = "quiet", className, type = "button", ...props }: ButtonProps) {
  return <button {...props} type={type} className={classes("mds-button", `mds-button--${variant}`, className)} />;
}

export function IconButton({
  label,
  className,
  title = label,
  ...props
}: Omit<ButtonProps, "aria-label"> & { label: string }) {
  return <Button {...props} aria-label={label} title={title} className={classes("mds-icon-button", className)} />;
}

export function TextField({
  label,
  hint,
  error,
  id,
  className,
  "aria-describedby": describedBy,
  ...props
}: ComponentPropsWithRef<"input"> & { label: string; hint?: string; error?: string }) {
  const generated = useId();
  const fieldId = id ?? generated;
  const descriptionId = `${fieldId}-description`;
  return (
    <div className="mds-field">
      <label htmlFor={fieldId}>{label}</label>
      <input
        {...props}
        id={fieldId}
        className={classes("mds-input", className)}
        aria-invalid={error ? true : props["aria-invalid"]}
        aria-describedby={classes(describedBy, (error || hint) && descriptionId) || undefined}
      />
      {(error || hint) && (
        <span id={descriptionId} className={error ? "mds-field-error" : "mds-hint"}>
          {error || hint}
        </span>
      )}
    </div>
  );
}

export function TextArea({
  label,
  hint,
  error,
  id,
  className,
  "aria-describedby": describedBy,
  ...props
}: ComponentPropsWithRef<"textarea"> & { label: string; hint?: string; error?: string }) {
  const generated = useId();
  const fieldId = id ?? generated,
    descriptionId = `${fieldId}-description`;
  return (
    <div className="mds-field">
      <label htmlFor={fieldId}>{label}</label>
      <textarea
        {...props}
        id={fieldId}
        className={classes("mds-input", className)}
        aria-invalid={error ? true : props["aria-invalid"]}
        aria-describedby={classes(describedBy, (error || hint) && descriptionId) || undefined}
      />
      {(error || hint) && (
        <span id={descriptionId} className={error ? "mds-field-error" : "mds-hint"}>
          {error || hint}
        </span>
      )}
    </div>
  );
}

export function Select({
  label,
  id,
  className,
  children,
  ...props
}: ComponentPropsWithRef<"select"> & {
  label: string;
}) {
  const generated = useId();
  return (
    <div className="mds-field">
      <label htmlFor={id ?? generated}>{label}</label>
      <select {...props} id={id ?? generated} className={classes("mds-input", className)}>
        {children}
      </select>
    </div>
  );
}

export function Switch({
  checked,
  onCheckedChange,
  label,
  disabled,
  id,
  "aria-describedby": describedBy,
}: {
  checked: boolean;
  /** `control`: the switch itself, for a dialog it opens to give focus back to. */
  onCheckedChange(checked: boolean, control: HTMLButtonElement): void;
  label: string;
  disabled?: boolean;
  id?: string;
  "aria-describedby"?: string;
}) {
  return (
    <button
      type="button"
      id={id}
      className="mds-switch"
      role="switch"
      aria-label={label}
      aria-describedby={describedBy}
      aria-checked={checked}
      disabled={disabled}
      onClick={(event) => onCheckedChange(!checked, event.currentTarget)}
    >
      <span />
    </button>
  );
}

/** Single-choice controls use native radios, including arrow-key navigation and form semantics. */
export function SegmentedControl<T extends string>({
  id,
  label,
  value,
  options,
  onChange,
  disabled,
  "aria-describedby": describedBy,
}: {
  id?: string;
  label: string;
  value: T;
  options: readonly { value: T; label: string }[];
  onChange(value: T): void;
  disabled?: boolean;
  "aria-describedby"?: string;
}) {
  const name = useId();
  return (
    <div id={id} className="mds-segmented" role="radiogroup" aria-label={label} aria-describedby={describedBy}>
      {options.map((option) => (
        <label key={option.value}>
          <input
            type="radio"
            name={name}
            value={option.value}
            checked={value === option.value}
            disabled={disabled}
            onChange={() => onChange(option.value)}
          />
          <span>{option.label}</span>
        </label>
      ))}
    </div>
  );
}

export function Badge({ children, className, ...props }: HTMLAttributes<HTMLSpanElement>) {
  return (
    <span {...props} className={classes("mds-badge", className)}>
      {children}
    </span>
  );
}

export function Notice({
  tone = "neutral",
  children,
  role,
}: {
  tone?: "neutral" | "warning" | "error";
  children: ReactNode;
  role?: "status" | "alert";
}) {
  return (
    <div className={`mds-notice mds-notice--${tone}`} role={role ?? (tone === "error" ? "alert" : "status")}>
      {children}
    </div>
  );
}

export function SettingRow({
  label,
  hint,
  controlId,
  hintId,
  children,
}: {
  label: string;
  hint?: string;
  controlId?: string;
  hintId?: string;
  children: ReactNode;
}) {
  return (
    <div className="mds-setting-row">
      <div className="mds-setting-text">
        {controlId ? (
          <label className="mds-label" htmlFor={controlId}>
            {label}
          </label>
        ) : (
          <div className="mds-label">{label}</div>
        )}
        {hint && (
          <div id={hintId} className="mds-hint">
            {hint}
          </div>
        )}
      </div>
      <div className="mds-setting-control">{children}</div>
    </div>
  );
}

export function Toolbar({ label, children }: { label: string; children: ReactNode }) {
  // A labelled group uses normal Tab order; it does not promise a roving-focus ARIA toolbar.
  return (
    <div className="mds-toolbar" role="group" aria-label={label}>
      {children}
    </div>
  );
}

export function Tooltip({
  label,
  children,
}: {
  label: string;
  children: ReactElement<{ "aria-describedby"?: string }>;
}) {
  const id = useId();
  const [dismissed, setDismissed] = useState(false);
  return (
    // biome-ignore lint/a11y/noNoninteractiveElementInteractions: a11y baseline
    // biome-ignore lint/a11y/noStaticElementInteractions: a11y baseline
    <span
      className="mds-tooltip-anchor"
      onMouseEnter={() => setDismissed(false)}
      onFocus={() => setDismissed(false)}
      onKeyDown={(event) => {
        if (event.key === "Escape") setDismissed(true);
      }}
    >
      {cloneElement(children, { "aria-describedby": classes(children.props["aria-describedby"], id) })}
      <span id={id} role="tooltip" className="mds-tooltip" data-dismissed={dismissed || undefined}>
        {label}
      </span>
    </span>
  );
}

/** An open dialog: where it gives the focus back to, and the dialog it was opened over. */
type OpenDialog = { element: HTMLElement; returnTo: Element | null; beneath: OpenDialog | null; closed: boolean };
const openDialogs: OpenDialog[] = [];

/**
 * Gives the focus back for the topmost dialog, which has just closed. A target that went with the
 * closing dialogs (a confirmation's "Close…" in the dialog that closed with it) passes the focus
 * down to the target of the dialog beneath.
 */
function returnFocus(from: OpenDialog) {
  const gone = (target: Element) => {
    for (let at: OpenDialog | null = from; at; at = at.beneath)
      if (at.closed && at.element.contains(target)) return true;
    return false;
  };
  for (let at: OpenDialog | null = from; at; at = at.beneath) {
    const target = at.returnTo;
    if (target instanceof HTMLElement && target.isConnected && !gone(target)) {
      target.focus({ preventScroll: true });
      return;
    }
  }
}

// What the open dialogs without a native modal hide of the page, counted: the page ends as it was
// before the first of them opened, whatever order they close in.
const pageHidden = new Map<HTMLElement, { ariaHidden: string | null; inert: boolean; holds: number }>();
const scroll = { overflow: "", holds: 0 };

function hidePage(nodes: HTMLElement[]) {
  for (const node of nodes) {
    let held = pageHidden.get(node);
    if (!held)
      pageHidden.set(node, (held = { ariaHidden: node.getAttribute("aria-hidden"), inert: node.inert, holds: 0 }));
    held.holds++;
    node.setAttribute("aria-hidden", "true");
    if ("inert" in node) node.inert = true;
  }
  if (scroll.holds++ === 0) scroll.overflow = document.body.style.overflow;
  document.body.style.overflow = "hidden";
}

function showPage(nodes: HTMLElement[]) {
  for (const node of nodes) {
    const held = pageHidden.get(node);
    if (!held || --held.holds > 0) continue;
    pageHidden.delete(node);
    if (held.ariaHidden === null) node.removeAttribute("aria-hidden");
    else node.setAttribute("aria-hidden", held.ariaHidden);
    if ("inert" in node) node.inert = held.inert;
  }
  if (--scroll.holds === 0) document.body.style.overflow = scroll.overflow;
}

export function Dialog({
  open,
  title,
  description,
  children,
  actions,
  onClose,
  returnFocusRef,
  initialFocusRef,
  size = "default",
  dismissible = true,
}: {
  open: boolean;
  title: string;
  description?: string;
  children?: ReactNode;
  actions: ReactNode;
  onClose(): void;
  returnFocusRef?: RefObject<HTMLElement | null>;
  initialFocusRef?: RefObject<HTMLElement | null>;
  size?: "default" | "wide";
  dismissible?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const id = useId();
  // Escape and a click on the backdrop close only the topmost overlay; a busy dialog still blocks.
  const layer = useDismissLayer({
    open,
    modal: true,
    inside: () => [ref.current],
    outside: dismissible,
    escape: dismissible,
    onDismiss: onClose,
  });
  const [nativeModal] = useState(
    () =>
      typeof HTMLDialogElement !== "undefined" &&
      typeof HTMLDialogElement.prototype.showModal === "function" &&
      typeof HTMLDialogElement.prototype.close === "function",
  );
  // A layout effect, so the dialog takes the page and the focus in the commit that shows it, and
  // gives them back in the commit that removes it. A passive one ran a task later: in between,
  // the focus was on the page and, without a native modal, the page was still hidden and inert.
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element || !open) return;
    const entry: OpenDialog = {
      element,
      returnTo: returnFocusRef?.current ?? document.activeElement,
      beneath: openDialogs.at(-1) ?? null,
      closed: false,
    };
    openDialogs.push(entry);
    const available = () =>
      [
        ...element.querySelectorAll<HTMLElement>(
          "button, input, select, textarea, summary, a[href], [tabindex], [contenteditable=true]",
        ),
      ].filter((node) => node.tabIndex >= 0 && !node.matches(":disabled") && node.getClientRects().length > 0);
    const focusInside = () => {
      const initial = initialFocusRef?.current;
      (initial && !initial.matches(":disabled") && initial.getClientRects().length
        ? initial
        : (available()[0] ?? element)
      ).focus({ preventScroll: true });
    };
    const hidden: HTMLElement[] = [];
    const keepFocus = (event: FocusEvent) => {
      // Only the topmost dialog holds focus; a confirmation over this one takes it.
      if (!element.contains(event.target as Node) && isTopDismissLayer(layer)) focusInside();
    };
    if (nativeModal) {
      element.showModal();
      initialFocusRef?.current?.focus({ preventScroll: true });
    } else {
      element.setAttribute("open", "");
      // Hide every sibling branch along the modal's ancestor path.
      for (let branch: Element | null = element; branch?.parentElement; branch = branch.parentElement) {
        for (const sibling of branch.parentElement.children)
          if (
            sibling !== branch &&
            sibling instanceof HTMLElement &&
            !["SCRIPT", "STYLE", "LINK"].includes(sibling.tagName)
          )
            hidden.push(sibling);
        if (branch.parentElement === document.body) break;
      }
      hidePage(hidden);
      document.addEventListener("focusin", keepFocus);
      focusInside();
    }
    return () => {
      // A dialog and a confirmation over it can close in one commit, in either order. Only the one
      // on top gives the focus back; one beneath it leaves that to the confirmation, closing next.
      const top = openDialogs.at(-1) === entry;
      openDialogs.splice(openDialogs.indexOf(entry), 1);
      entry.closed = true;
      if (nativeModal) {
        element.close();
        // Observed in WebKit (replace-in-vault.spec.ts): after close() here, focus() on an element
        // added in the same commit was ignored until the style was updated. The exact rule is a
        // guess: that such an element is judged by the style from while the dialog was modal.
        void getComputedStyle(element).display;
      } else {
        document.removeEventListener("focusin", keepFocus);
        element.removeAttribute("open");
        showPage(hidden);
      }
      if (top) returnFocus(entry);
    };
  }, [open, returnFocusRef, initialFocusRef, nativeModal, layer]);
  const dialog = (
    <dialog
      ref={ref}
      className={`mds-dialog mds-dialog--${size}${nativeModal ? "" : " mds-dialog--fallback"}`}
      aria-modal={open || undefined}
      aria-labelledby={`${id}-title`}
      aria-describedby={description ? `${id}-description` : undefined}
      tabIndex={-1}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          dismissOnEscape(event);
          return;
        }
        if (event.key !== "Tab" || event.altKey || event.ctrlKey || event.metaKey) return;
        const focusable = [
          ...event.currentTarget.querySelectorAll<HTMLElement>(
            "button, input, select, textarea, summary, a[href], [tabindex], [contenteditable=true]",
          ),
        ].filter(
          (element) => element.tabIndex >= 0 && !element.matches(":disabled") && element.getClientRects().length > 0,
        );
        // Safari's Tab preference can skip buttons. Keep the modal sequence explicit.
        event.preventDefault();
        const current = focusable.indexOf(document.activeElement as HTMLElement);
        const next =
          current < 0
            ? event.shiftKey
              ? focusable.length - 1
              : 0
            : (current + (event.shiftKey ? -1 : 1) + focusable.length) % focusable.length;
        (focusable[next] ?? event.currentTarget).focus();
      }}
      onCancel={(event) => {
        event.preventDefault();
        if (dismissible && isTopDismissLayer(layer)) onClose();
      }}
    >
      <header className="mds-dialog-header">
        <div>
          <h2 id={`${id}-title`}>{title}</h2>
          {description && <p id={`${id}-description`}>{description}</p>}
        </div>
        <IconButton label={t("Close dialog")} onClick={onClose} disabled={!dismissible}>
          <X />
        </IconButton>
      </header>
      <DismissScope layer={layer}>
        {children && <div className="mds-dialog-body">{children}</div>}
        <footer className="mds-dialog-actions">{actions}</footer>
      </DismissScope>
    </dialog>
  );
  return nativeModal ? (
    dialog
  ) : (
    <div className="mds-dialog-fallback-backdrop" hidden={!open}>
      {dialog}
    </div>
  );
}

export type MenuAction = {
  id: string;
  label: string;
  shortcut?: string;
  danger?: boolean;
  disabled?: boolean;
  separatorBefore?: boolean;
  /** `trigger`: the menu's button, which has focus again, for a dialog the action opens to give
   *  focus back to. */
  onSelect(trigger: HTMLButtonElement | null): void;
};

/** Single-level action menu; nested/context menus are intentionally outside this first candidate. */
export function MenuButton({
  label,
  items,
  ariaLabel,
}: {
  label: string;
  items: readonly MenuAction[];
  /** A fuller name for the button and its menu when the visible label is short, such as "More";
   *  it should start with the visible label. */
  ariaLabel?: string;
}) {
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const id = useId();
  const initialFocus = useRef<"first" | "last" | "menu">("menu");
  const close = () => {
    setOpen(false);
    trigger.current?.focus();
  };
  // The anchor holds the trigger, so pressing the trigger of an open menu toggles it closed.
  useDismissLayer({
    open,
    inside: () => [anchor.current],
    onDismiss: (reason) => (reason === "escape" ? close() : setOpen(false)),
  });
  useEffect(() => {
    if (!open) return;
    const buttons = menu.current?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)");
    if (initialFocus.current === "menu" || !buttons?.length) menu.current?.focus();
    else buttons[initialFocus.current === "last" ? buttons.length - 1 : 0]?.focus();
  }, [open]);
  return (
    // biome-ignore lint/a11y/noNoninteractiveElementInteractions: a11y baseline
    // biome-ignore lint/a11y/noStaticElementInteractions: a11y baseline
    <div ref={anchor} className="mds-menu-anchor" onKeyDown={open ? dismissOnEscape : undefined}>
      <Button
        ref={trigger}
        variant="secondary"
        aria-haspopup="menu"
        aria-label={ariaLabel}
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={(event) => {
          initialFocus.current = event.detail === 0 ? "first" : "menu";
          setOpen(!open);
        }}
        onKeyDown={(event) => {
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            initialFocus.current = event.key === "ArrowUp" ? "last" : "first";
            setOpen(true);
          }
        }}
      >
        {label}
        <ChevronDown className="mds-menu-chevron" aria-hidden="true" />
      </Button>
      {open && (
        <div
          ref={menu}
          id={id}
          className="mds-menu"
          role="menu"
          aria-label={ariaLabel ?? label}
          tabIndex={-1}
          onBlur={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false);
          }}
          onKeyDown={(event) => {
            if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
              event.preventDefault();
              const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")];
              const current = buttons.indexOf(document.activeElement as HTMLButtonElement);
              const next =
                event.key === "Home"
                  ? 0
                  : event.key === "End"
                    ? buttons.length - 1
                    : current < 0
                      ? event.key === "ArrowUp"
                        ? buttons.length - 1
                        : 0
                      : (current + (event.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length;
              buttons[next]?.focus();
            }
          }}
        >
          {items.map((item) => (
            <div key={item.id} role="none">
              {item.separatorBefore && <div className="mds-menu-separator" role="separator" />}
              <button
                type="button"
                role="menuitem"
                tabIndex={-1}
                disabled={item.disabled}
                className={item.danger ? "mds-menu-danger" : undefined}
                onPointerMove={(event) => {
                  if (event.pointerType !== "touch" && !item.disabled)
                    event.currentTarget.focus({ preventScroll: true });
                }}
                onClick={() => {
                  close();
                  item.onSelect(trigger.current);
                }}
              >
                <span>{item.label}</span>
                {item.shortcut && <kbd>{item.shortcut}</kbd>}
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/** A labelled settings subsection. The consumer supplies the preference scope in its description. */
export function SettingsGroup({
  title,
  description,
  children,
}: {
  title: string;
  description?: string;
  children: ReactNode;
}) {
  const id = useId();
  return (
    <section className="mds-settings-group" aria-labelledby={id}>
      <header>
        <h3 id={id}>{title}</h3>
        {description && <p className="mds-hint">{description}</p>}
      </header>
      {children}
    </section>
  );
}

// The same colours as `--folder-*` in styles/theme.css, written out because the design-system gallery
// (design-system.html) draws this picker without the app's theme.css, where var(--folder-red) would be
// unset. scripts/tests/ui-styles.test.mjs checks that the two lists stay equal.
export const FOLDER_COLOR_OPTIONS = [
  { value: "", label: msgc("colour", "Default"), color: "transparent" },
  { value: "red", label: msg("Red"), color: "#d65a5a" },
  { value: "orange", label: msg("Orange"), color: "#dc923b" },
  { value: "green", label: msg("Green"), color: "#52a77a" },
  { value: "blue", label: msg("Blue"), color: "#5d91dd" },
  { value: "purple", label: msg("Purple"), color: "#ab78d2" },
] as const;

/** Visible names and native radios make swatches usable without relying on color alone. */
export function ColorPicker({
  label,
  value,
  options,
  disabled,
  onChange,
  "aria-describedby": describedBy,
}: {
  label: string;
  value: string;
  options: readonly { value: string; label: MessageKey; color: string }[];
  disabled?: boolean;
  onChange(value: string): void;
  "aria-describedby"?: string;
}) {
  const name = useId();
  return (
    <div className="mds-color-picker" role="radiogroup" aria-label={label} aria-describedby={describedBy}>
      {options.map((option) => (
        <label key={option.value} className="mds-color-option">
          <input
            type="radio"
            name={name}
            value={option.value}
            checked={value === option.value}
            disabled={disabled}
            onChange={() => onChange(option.value)}
          />
          <span className="mds-color-swatch" style={{ backgroundColor: option.color }} aria-hidden="true" />
          <span>{t(option.label)}</span>
        </label>
      ))}
    </div>
  );
}
