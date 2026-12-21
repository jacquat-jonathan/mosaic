// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { afterEach, describe, expect, test, vi } from "vitest";
import { Button, Dialog, MenuButton } from "./components";
import { DismissScope, openDismissLayer, useDismissLayer, useDismissRegion } from "./dismiss";
import { CalendarChooser } from "./planning";

afterEach(cleanup);

/** A full click: press and release on the same element. */
const click = (element: Element) => {
  fireEvent.pointerDown(element);
  fireEvent.pointerUp(element);
  fireEvent.click(element);
};
const pressEscape = (element: Element = document.activeElement ?? document.body) =>
  fireEvent.keyDown(element, { key: "Escape" });
// jsdom has no showModal, so Dialog renders its fallback backdrop around the dialog.
const backdrop = (dialog: HTMLElement) => dialog.closest(".mds-dialog-fallback-backdrop")!;
const dialogNamed = (name: string) =>
  [...document.querySelectorAll<HTMLElement>("dialog")].find((node) => node.textContent?.includes(name))!;

test("a menu closes on a press outside that still reaches its target, and its trigger toggles it", () => {
  const outsidePress = vi.fn();
  render(
    <>
      <button type="button" onPointerDown={outsidePress}>
        Elsewhere
      </button>
      <MenuButton label="Export" items={[{ id: "csv", label: "CSV", onSelect: () => {} }]} />
    </>,
  );
  const trigger = screen.getByRole("button", { name: "Export" });
  click(trigger);
  expect(screen.getByRole("menu")).toBeTruthy();
  fireEvent.pointerDown(screen.getByRole("menuitem", { name: "CSV" }));
  expect(screen.getByRole("menu")).toBeTruthy();

  fireEvent.pointerDown(screen.getByRole("button", { name: "Elsewhere" }));
  expect(screen.queryByRole("menu")).toBeNull();
  expect(outsidePress).toHaveBeenCalledOnce();

  click(trigger);
  expect(trigger.getAttribute("aria-expanded")).toBe("true");
  click(trigger);
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
  expect(screen.queryByRole("menu")).toBeNull();

  click(trigger);
  pressEscape();
  expect(screen.queryByRole("menu")).toBeNull();
  expect(document.activeElement).toBe(trigger);
});

test("a checkbox dropdown stays open while its items toggle", () => {
  const change = vi.fn();
  render(
    <CalendarChooser
      layers={[{ id: "events", label: "Local events", visible: true }]}
      onVisibilityChange={change}
      actions={<Button>Manage subscriptions…</Button>}
    />,
  );
  const trigger = screen.getByRole("button", { name: "Calendars" });
  click(trigger);
  click(screen.getByRole("checkbox", { name: "Local events" }));
  expect(change).toHaveBeenCalledWith("events", false);
  expect(screen.getByRole("group", { name: "Calendars" })).toBeTruthy();

  pressEscape(screen.getByRole("checkbox", { name: "Local events" }));
  expect(screen.queryByRole("group", { name: "Calendars" })).toBeNull();
  expect(document.activeElement).toBe(trigger);

  click(trigger);
  fireEvent.pointerDown(document.body);
  expect(screen.queryByRole("group", { name: "Calendars" })).toBeNull();
});

function Modal({ dismissible = true, onClose }: { dismissible?: boolean; onClose(): void }) {
  return (
    <Dialog open title="Rename" onClose={onClose} dismissible={dismissible} actions={<Button>Save</Button>}>
      <input aria-label="Name" />
      <MenuButton label="More" items={[{ id: "copy", label: "Copy", onSelect: () => {} }]} />
    </Dialog>
  );
}

function ConfirmOverModal({ onCloseOuter }: { onCloseOuter(): void }) {
  const [confirm, setConfirm] = useState(true);
  return (
    <>
      <Modal onClose={onCloseOuter} />
      <Dialog open={confirm} title="Discard changes?" onClose={() => setConfirm(false)} actions={null} />
    </>
  );
}

/** A date picker portalled to the body, outside its popover's DOM. */
function Portalled() {
  const ref = useRef<HTMLDivElement>(null);
  useDismissRegion(ref);
  return createPortal(
    <div ref={ref}>
      <button type="button">Pick a date</button>
    </div>,
    document.body,
  );
}

function Popover({ onDismiss }: { onDismiss(): void }) {
  const panel = useRef<HTMLDivElement>(null);
  const layer = useDismissLayer({ open: true, inside: () => [panel.current], onDismiss });
  return (
    <div ref={panel}>
      <DismissScope layer={layer}>
        <Portalled />
      </DismissScope>
    </div>
  );
}

test("a dialog closes on a click on its backdrop, not on a drag that ends there", () => {
  const close = vi.fn();
  render(<Modal onClose={close} />);
  const dialog = dialogNamed("Rename");
  const input = dialog.querySelector("input")!;

  // Selecting text: pressed in the field, released on the backdrop; the click lands on their common ancestor.
  fireEvent.pointerDown(input);
  fireEvent.pointerUp(backdrop(dialog));
  fireEvent.click(backdrop(dialog));
  expect(close).not.toHaveBeenCalled();

  click(input);
  expect(close).not.toHaveBeenCalled();

  click(backdrop(dialog));
  expect(close).toHaveBeenCalledOnce();
});

test("a press on the backdrop that never became a click is not paired with a later scripted click", async () => {
  const close = vi.fn();
  render(<Modal onClose={close} />);
  const dialog = dialogNamed("Rename");
  fireEvent.pointerDown(backdrop(dialog));
  fireEvent.pointerUp(backdrop(dialog));
  await act(() => new Promise((resolve) => setTimeout(resolve)));
  fireEvent.click(backdrop(dialog));
  expect(close).not.toHaveBeenCalled();

  fireEvent.pointerDown(backdrop(dialog));
  fireEvent.pointerCancel(backdrop(dialog));
  fireEvent.click(backdrop(dialog));
  expect(close).not.toHaveBeenCalled();
});

test("a busy dialog ignores Escape and the backdrop", () => {
  const close = vi.fn();
  render(<Modal dismissible={false} onClose={close} />);
  const dialog = dialogNamed("Rename");
  click(backdrop(dialog));
  const event = pressEscape(dialog.querySelector("input")!);
  expect(close).not.toHaveBeenCalled();
  // Still prevented, so a native modal never turns the key into a cancel.
  expect(event).toBe(false);
});

test("a menu inside a dialog closes first, by a press outside it or by Escape", () => {
  const close = vi.fn();
  render(<Modal onClose={close} />);
  const dialog = dialogNamed("Rename");
  const more = [...dialog.querySelectorAll("button")].find((node) => node.textContent === "More")!;

  click(more);
  click(dialog.querySelector("input")!);
  expect(dialog.querySelector('[role="menu"]')).toBeNull();

  click(more);
  click(backdrop(dialog));
  expect(dialog.querySelector('[role="menu"]')).toBeNull();
  expect(close).not.toHaveBeenCalled();

  click(more);
  pressEscape();
  expect(dialog.querySelector('[role="menu"]')).toBeNull();
  expect(close).not.toHaveBeenCalled();
  pressEscape(dialog.querySelector("input")!);
  expect(close).toHaveBeenCalledOnce();
});

test("a confirmation over a dialog closes alone", () => {
  const closeOuter = vi.fn();
  render(<ConfirmOverModal onCloseOuter={closeOuter} />);
  click(backdrop(dialogNamed("Discard changes?")));
  expect(dialogNamed("Discard changes?").hasAttribute("open")).toBe(false);
  expect(closeOuter).not.toHaveBeenCalled();
  pressEscape(dialogNamed("Rename").querySelector("input")!);
  expect(closeOuter).toHaveBeenCalledOnce();
});

/** A dialog closed by the app; what the page looks like in the commit that removes it. */
function ClosedByTheApp({ onRemoved }: { onRemoved(focus: Element | null, hidden: boolean): void }) {
  const [open, setOpen] = useState(true);
  const opener = useRef<HTMLButtonElement>(null);
  // Runs in the layout phase of the commit that removes the dialog: after the dialog's layout
  // cleanup (the mutation phase of the same commit), before any passive cleanup.
  useLayoutEffect(() => {
    if (!open) onRemoved(document.activeElement, !!opener.current?.closest("[aria-hidden]"));
  }, [open, onRemoved]);
  return (
    <>
      <button ref={opener} type="button">
        Sign in
      </button>
      {open && (
        <Dialog open title="Waiting" onClose={() => setOpen(false)} returnFocusRef={opener} actions={null}>
          <Button onClick={() => setOpen(false)}>Signed in</Button>
        </Dialog>
      )}
    </>
  );
}

test("a dialog gives the page and the focus back in the commit that removes it", () => {
  const removed = vi.fn();
  render(<ClosedByTheApp onRemoved={removed} />);
  const opener = screen.getByText("Sign in");
  expect(opener.getAttribute("aria-hidden")).toBe("true");
  click(screen.getByRole("button", { name: "Signed in" }));
  expect(removed).toHaveBeenCalledExactlyOnceWith(opener, false);
});

function ConfirmOpenedLater() {
  const [confirm, setConfirm] = useState(false);
  return (
    <>
      <Dialog
        open
        title="Rename"
        onClose={() => {}}
        actions={<Button onClick={() => setConfirm(true)}>Delete…</Button>}
      />
      {confirm && (
        <Dialog open title="Delete it?" onClose={() => setConfirm(false)} actions={<Button>Delete</Button>} />
      )}
    </>
  );
}

test("a confirmation opened over a dialog takes the focus from it", () => {
  render(<ConfirmOpenedLater />);
  click(screen.getByRole("button", { name: "Delete…" }));
  expect(dialogNamed("Delete it?").contains(document.activeElement)).toBe(true);
});

/** A dialog opened from a button, a confirmation opened over it later, and one answer that closes both. */
function EditThenDiscard({ inside }: { inside: boolean }) {
  const [open, setOpen] = useState(false),
    [confirm, setConfirm] = useState(false);
  const opener = useRef<HTMLButtonElement>(null);
  const confirmation = confirm && (
    <Dialog
      open
      title="Discard the changes?"
      onClose={() => setConfirm(false)}
      actions={
        <Button
          onClick={() => {
            setConfirm(false);
            setOpen(false);
          }}
        >
          Discard
        </Button>
      }
    />
  );
  return (
    <>
      <button ref={opener} type="button" onClick={() => setOpen(true)}>
        Edit
      </button>
      {open && (
        <Dialog
          open
          title="Edit"
          onClose={() => setOpen(false)}
          returnFocusRef={opener}
          actions={<Button onClick={() => setConfirm(true)}>Close…</Button>}
        >
          <input aria-label="Title" />
          {inside && confirmation}
        </Dialog>
      )}
      {!inside && confirmation}
    </>
  );
}

/**
 * The native modal as a browser has it, enough for focus: `showModal` puts the dialog on top and
 * focuses its first control, and nothing outside the topmost connected modal can take the focus.
 * Observed in WebKit (replace-in-vault.spec.ts): after `close()` on a modal still in the page,
 * `focus()` on an element added in the same commit was ignored until the style was updated. The
 * exact rule is a guess; this models it as a style that is stale after `close()`, which refuses
 * the focus to elements added since. Elements already rendered refresh it first, so the focus can
 * still go back to an opener, as WebKit E2E showed it does.
 */
function nativeModals() {
  const modals: HTMLDialogElement[] = [];
  const focus = HTMLElement.prototype.focus;
  const computed = window.getComputedStyle;
  const prototype = HTMLDialogElement.prototype as Partial<HTMLDialogElement>;
  let stale = false,
    rendered = new WeakSet<Element>();
  const updateStyle = () => {
    stale = false;
    rendered = new WeakSet(document.querySelectorAll("*"));
  };
  window.getComputedStyle = (element, pseudo) => {
    updateStyle();
    return computed(element, pseudo);
  };
  prototype.showModal = function (this: HTMLDialogElement) {
    this.setAttribute("open", "");
    modals.push(this);
    updateStyle();
    (this.querySelector<HTMLElement>("input, button:not(:disabled)") ?? this).focus();
  };
  prototype.close = function (this: HTMLDialogElement) {
    this.removeAttribute("open");
    modals.splice(modals.indexOf(this) >>> 0, 1);
    if (this.isConnected) stale = true;
  };
  HTMLElement.prototype.focus = function (this: HTMLElement, options?: FocusOptions) {
    if (rendered.has(this)) updateStyle();
    else if (stale) return;
    const top = modals.filter((modal) => modal.isConnected).at(-1);
    if (!top || top.contains(this)) focus.call(this, options);
  };
  return () => {
    delete prototype.showModal;
    delete prototype.close;
    HTMLElement.prototype.focus = focus;
    window.getComputedStyle = computed;
  };
}

/** jsdom has no `inert`; a reflecting property lets the fallback set it and the test read it. */
function inertProperty() {
  Object.defineProperty(HTMLElement.prototype, "inert", {
    configurable: true,
    get(this: HTMLElement) {
      return this.hasAttribute("inert");
    },
    set(this: HTMLElement, value: boolean) {
      this.toggleAttribute("inert", value);
    },
  });
  return () => {
    delete (HTMLElement.prototype as { inert?: boolean }).inert;
  };
}

describe.each([
  ["without a native modal", inertProperty],
  ["with a native modal", nativeModals],
])("a dialog and a confirmation over it, closed by one answer, %s", (_, setUp) => {
  let undo = () => {};
  afterEach(() => undo());
  test.each([
    ["beside the dialog", false],
    ["inside the dialog", true],
  ])("give the focus back to the dialog's opener and the whole page back, the confirmation %s", (_, inside) => {
    undo = setUp();
    const { container } = render(<EditThenDiscard inside={inside} />);
    const opener = screen.getByRole("button", { name: "Edit" });
    opener.focus();
    click(opener);
    click(screen.getByRole("button", { name: "Close…" }));
    expect(dialogNamed("Discard the changes?").contains(document.activeElement)).toBe(true);
    click(screen.getByRole("button", { name: "Discard" }));
    expect(document.querySelector("dialog")).toBeNull();
    expect(document.activeElement).toBe(opener);
    expect(container.querySelector("[aria-hidden], [inert]")).toBeNull();
    expect(container.getAttribute("aria-hidden")).toBeNull();
    expect(container.hasAttribute("inert")).toBe(false);
    expect(document.body.style.overflow).toBe("");
  });
});

/** A field that takes the focus when it appears, as the search panel does. */
function FindPanel() {
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => input.current?.focus(), []);
  return <input ref={input} aria-label="Find" />;
}

/** A command in a dialog that closes it and brings up the find panel where its opener was. */
function FindFromADialog() {
  const [open, setOpen] = useState(false),
    [find, setFind] = useState(false);
  return (
    <>
      {find ? (
        <FindPanel />
      ) : (
        <button type="button" onClick={() => setOpen(true)}>
          Commands
        </button>
      )}
      {open && (
        <Dialog
          open
          title="Commands"
          onClose={() => setOpen(false)}
          actions={
            <Button
              onClick={() => {
                setOpen(false);
                setFind(true);
              }}
            >
              Find in notes
            </Button>
          }
        />
      )}
    </>
  );
}

describe.each([
  ["without a native modal", inertProperty],
  ["with a native modal", nativeModals],
])("a dialog closed by an action that brings up a field, %s", (_, setUp) => {
  let undo = () => {};
  afterEach(() => undo());
  test("leaves the focus in that field", () => {
    undo = setUp();
    render(<FindFromADialog />);
    const opener = screen.getByRole("button", { name: "Commands" });
    opener.focus();
    click(opener);
    click(screen.getByRole("button", { name: "Find in notes" }));
    expect(document.querySelector("dialog")).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "Find" }));
  });
});

test("content portalled out of an overlay counts as inside it", () => {
  const dismiss = vi.fn();
  render(
    <>
      <button type="button">Elsewhere</button>
      <Popover onDismiss={dismiss} />
    </>,
  );
  click(screen.getByRole("button", { name: "Pick a date" }));
  expect(dismiss).not.toHaveBeenCalled();
  fireEvent.pointerDown(screen.getByRole("button", { name: "Elsewhere" }));
  expect(dismiss).toHaveBeenCalledExactlyOnceWith("outside", expect.any(Event));
});

test("one Escape closes one layer, and an Escape something inside used closes none", () => {
  const lower = vi.fn(),
    upper = vi.fn();
  const field = document.createElement("input");
  document.body.append(field);
  const removeLower = openDismissLayer({ inside: () => [field], dismiss: lower });
  let removeUpper = openDismissLayer({ inside: () => [field], dismiss: upper });
  // The upper layer closes itself during the key's dispatch, as a real browser commits it.
  const closeUpper = () => removeUpper();
  field.addEventListener("keydown", closeUpper);
  pressEscape(field);
  expect(lower).not.toHaveBeenCalled();
  expect(upper).not.toHaveBeenCalled();
  field.removeEventListener("keydown", closeUpper);

  removeUpper = openDismissLayer({ inside: () => [field], dismiss: upper });
  field.addEventListener("keydown", (event) => event.preventDefault(), { once: true });
  pressEscape(field);
  expect(upper).not.toHaveBeenCalled();
  pressEscape(field);
  expect(upper).toHaveBeenCalledExactlyOnceWith("escape", expect.any(KeyboardEvent));
  expect(lower).not.toHaveBeenCalled();
  removeUpper();
  removeLower();
  field.remove();
});

test("with focus outside the topmost layer, Escape closes it before anything else sees the key", () => {
  const dismiss = vi.fn(),
    editor = vi.fn();
  const field = document.createElement("input");
  document.body.append(field);
  // A canvas editor that uses Escape itself, while a palette that didn't take focus is open.
  field.addEventListener("keydown", editor);
  const remove = openDismissLayer({ inside: () => [], dismiss });
  pressEscape(field);
  expect(dismiss).toHaveBeenCalledOnce();
  expect(editor).not.toHaveBeenCalled();
  remove();
  field.remove();
});
