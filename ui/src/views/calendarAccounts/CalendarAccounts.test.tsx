// @vitest-environment jsdom
// Settings › Calendar accounts against the in-memory backend: every state the section shows, and
// that nothing secret outlives the form it was typed into.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { install } from "../../i18n";
import { api } from "../../ipc/api";
import { calendarSync } from "../../ipc/calendarSync";
import { mockCommands, mockInvoke, resetMock } from "../../ipc/mock";
import { GUARD_CHANGED } from "../../ipc/mock/calendarSync";
import { err } from "../../ipc/mock/files";
import type { PlannerEvent } from "../../ipc/types";
import { useVault } from "../../state/vault";
import CalendarAccounts from "./CalendarAccounts";
import { sentence } from "./words";

const PASSWORD = "app-password-for-the-test";
const CLIENT_SECRET = "test-client-secret";
const CLIENT_FILE = JSON.stringify({ installed: { client_id: "test-client-id", client_secret: CLIENT_SECRET } });
const hook = (op: string, args: Record<string, unknown> = {}) => mockInvoke("mock_calendar_sync", { op, ...args });
const events = () => api.plannerEvents(false, true) as Promise<PlannerEvent[]>;

async function connect() {
  return calendarSync.connectCaldav({
    name: "iCloud",
    server: "https://caldav.icloud.com",
    username: "ada@example.com",
    password: PASSWORD,
    timezone: "UTC",
  });
}
async function connectAndSync(calendar = "Personal") {
  const account = await connect();
  const found = account.calendars.find((item) => item.name === calendar)!;
  await calendarSync.setCalendar(found.id, { enabled: true });
  return { account, calendar: found };
}
async function connectGoogle() {
  await calendarSync.saveGoogleClient({ file: CLIENT_FILE });
  return calendarSync.signInGoogle({ name: "Google", address: "ada@example.com", timezone: "UTC" });
}
const show = async () => {
  const view = render(<CalendarAccounts />);
  await screen.findByRole("button", { name: "Add account…" });
  await waitFor(() => expect(screen.queryByText("Loading calendar accounts…")).toBeNull());
  return view;
};
const account = (name: string) => screen.getByRole("article", { name });
/** What every field holds right now. The markup does not show it: a typed value is not an attribute. */
const fieldValues = () =>
  [...document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>("input, textarea")].map((field) => field.value);
/** A secret is in no markup and in no field of the page, whatever is open. */
const nowhereOnThePage = (secret: string) => {
  expect(document.body.innerHTML).not.toContain(secret);
  expect(fieldValues().join("\n")).not.toContain(secret);
};
const field = (label: string) => screen.getByLabelText(label) as HTMLInputElement | HTMLTextAreaElement;
/** jsdom lays nothing out, so the dialog can't see that its buttons are visible: say they are. */
const laidOut = () => vi.spyOn(HTMLElement.prototype, "getClientRects").mockReturnValue([{}] as unknown as DOMRectList);

beforeEach(async () => {
  resetMock();
  useVault.setState({ vault: await mockCommands.openVault("/mock/vault") });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  useVault.setState({ vault: null });
});

describe("adding an account", () => {
  test("a password account: refused password, then connect, preview, choose calendars, synced", async () => {
    const user = userEvent.setup();
    laidOut();
    await show();
    expect(screen.getByText("No calendar account is connected to this vault.")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Add account…" }));
    const dialog = await screen.findByRole("dialog", { name: "Add a calendar account" });
    // The kinds come from the host: one button each, the first focused.
    const kinds = within(dialog).getByRole("group", { name: "Kind of account" });
    expect(within(kinds).getAllByRole("button")).toHaveLength(3);
    await waitFor(() => expect(document.activeElement).toBe(within(kinds).getByRole("button", { name: /CalDAV/ })));
    await user.keyboard("{Enter}");

    const form = await screen.findByRole("dialog", { name: "Connect a CalDAV account" });
    expect((within(form).getByLabelText("Server address") as HTMLInputElement).value).toBe("https://caldav.icloud.com");
    expect(within(form).getByText(/app-specific password/)).toBeTruthy();
    await user.selectOptions(within(form).getByLabelText("Service"), "fastmail");
    expect((within(form).getByLabelText("Server address") as HTMLInputElement).value).toBe(
      "https://caldav.fastmail.com",
    );
    const connectButton = within(form).getByRole("button", { name: "Connect" }) as HTMLButtonElement;
    expect(connectButton.disabled).toBe(true);
    await user.type(within(form).getByLabelText("User name"), "ada@example.com");
    const password = within(form).getByLabelText("App password") as HTMLInputElement;
    expect(password.type).toBe("password");
    await user.type(password, "wrong");
    await user.click(connectButton);
    // Refused: the sentence is shown and the field is empty again.
    expect((await within(form).findByRole("alert")).textContent).toBe("The calendar server refused the sign-in.");
    expect(password.value).toBe("");

    const sent = vi.spyOn(calendarSync, "connectCaldav");
    await user.type(password, PASSWORD);
    await user.click(connectButton);
    const choose = await screen.findByRole("dialog", { name: "Choose calendars to sync" });
    expect(sent).toHaveBeenCalledTimes(1);
    // The password went out once and is nowhere in the page afterwards.
    expect(sent.mock.calls[0][0].password).toBe(PASSWORD);
    nowhereOnThePage(PASSWORD);
    expect(within(choose).getByText(/Nothing has been imported yet/)).toBeTruthy();
    expect(await events()).toEqual([]);
    const list = within(choose).getByRole("list", { name: "Calendars of the account" });
    expect(within(list).getByText("3 events would be added to Mosaic.")).toBeTruthy();
    expect(within(list).getByText("2 events would be added to Mosaic.")).toBeTruthy();
    expect(within(list).getByText("Lunch with Sam")).toBeTruthy();
    expect(within(list).getByText(/read-only: this account can't change it/)).toBeTruthy();
    const sync = within(choose).getByRole("button", { name: /^Sync/ }) as HTMLButtonElement;
    expect(sync.disabled).toBe(true);
    await user.click(within(list).getByRole("checkbox", { name: /Personal/ }));
    await user.click(within(list).getByRole("checkbox", { name: /Work/ }));
    await user.click(within(list).getByRole("checkbox", { name: /Work/ }));
    await user.click(within(choose).getByRole("button", { name: "Sync 1 calendar" }));

    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    const card = account("ada@example.com");
    expect(within(card).getByText("Up to date")).toBeTruthy();
    expect(within(card).getByText(/^3 events · synced/)).toBeTruthy();
    expect(within(card).getAllByText("Not synced.")).toHaveLength(2);
    expect((await events()).map((item) => item.title).sort()).toEqual(["Dentist", "Lunch with Sam", "Trip to Lisbon"]);
  });

  test("leaving the password form empties it, and the dialog can be given up at any step", async () => {
    const user = userEvent.setup();
    await show();
    await user.click(screen.getByRole("button", { name: "Add account…" }));
    await user.click(await screen.findByRole("button", { name: /CalDAV/ }));
    await user.type(screen.getByLabelText("App password"), PASSWORD);
    await user.click(screen.getByRole("button", { name: "Back" }));
    await user.click(await screen.findByRole("button", { name: /CalDAV/ }));
    expect((screen.getByLabelText("App password") as HTMLInputElement).value).toBe("");
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect((await calendarSync.overview()).accounts).toEqual([]);
  });

  test("a form sent twice before the page redraws makes one request", async () => {
    const user = userEvent.setup();
    await show();
    await user.click(screen.getByRole("button", { name: "Add account…" }));
    await user.click(await screen.findByRole("button", { name: /CalDAV/ }));
    await user.type(field("User name"), "ada@example.com");
    await user.type(field("App password"), PASSWORD);
    const sent = vi.spyOn(calendarSync, "connectCaldav");
    const form = field("App password").closest("form")!;
    // A double click, or Enter held down: both arrive before React has drawn "Connecting…".
    act(() => {
      fireEvent.submit(form);
      fireEvent.submit(form);
    });
    await screen.findByRole("dialog", { name: "Choose calendars to sync" });
    expect(sent).toHaveBeenCalledTimes(1);
    expect((await calendarSync.overview()).accounts).toHaveLength(1);
  });

  test("no secret field keeps what was typed: after an error, Back, Cancel and opening the form again", async () => {
    const user = userEvent.setup();
    await show();
    const open = async (kind: RegExp) => {
      await user.click(screen.getByRole("button", { name: "Add account…" }));
      await user.click(await screen.findByRole("button", { name: kind }));
    };
    const cancel = async () => {
      await user.click(screen.getByRole("button", { name: "Cancel" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      nowhereOnThePage(PASSWORD);
      nowhereOnThePage(CLIENT_SECRET);
    };

    // The app password: typed and given up, typed and refused, typed and left with Back.
    await open(/CalDAV/);
    await user.type(field("App password"), PASSWORD);
    expect(field("App password").value).toBe(PASSWORD);
    await cancel();
    await open(/CalDAV/);
    expect(field("App password").value).toBe("");
    await user.type(field("User name"), "ada@example.com");
    const refused = vi.spyOn(calendarSync, "connectCaldav").mockRejectedValueOnce({ code: "invalid", message: "no" });
    await user.type(field("App password"), PASSWORD);
    await user.click(screen.getByRole("button", { name: "Connect" }));
    await screen.findByRole("alert");
    expect(refused.mock.calls[0][0].password).toBe(PASSWORD);
    expect(field("App password").value).toBe("");
    nowhereOnThePage(PASSWORD);
    await user.type(field("App password"), PASSWORD);
    await user.click(screen.getByRole("button", { name: "Back" }));
    nowhereOnThePage(PASSWORD);
    await user.click(await screen.findByRole("button", { name: /CalDAV/ }));
    expect(field("App password").value).toBe("");
    await cancel();

    // The client file, pasted: given up, refused, left with Back.
    const pasted = "Or paste the file's contents";
    await open(/Google/);
    await user.click(field(pasted));
    await user.paste(CLIENT_FILE);
    expect(field(pasted).value).toBe(CLIENT_FILE);
    await cancel();
    await open(/Google/);
    expect(field(pasted).value).toBe("");
    const save = vi.spyOn(calendarSync, "saveGoogleClient").mockRejectedValue({ code: "invalid", message: "no" });
    await user.click(field(pasted));
    await user.paste(CLIENT_FILE);
    await user.click(screen.getByRole("button", { name: "Save client" }));
    await screen.findByRole("alert");
    expect(field(pasted).value).toBe("");
    nowhereOnThePage(CLIENT_SECRET);
    await user.click(field(pasted));
    await user.paste(CLIENT_FILE);
    await user.click(screen.getByRole("button", { name: "Back" }));
    nowhereOnThePage(CLIENT_SECRET);
    await user.click(await screen.findByRole("button", { name: /Google/ }));
    expect(field(pasted).value).toBe("");

    // The client secret, typed: refused, left with Back, given up.
    await user.click(screen.getByText("Enter the client id and secret instead"));
    await user.type(field("Client id"), "typed-client-id");
    await user.type(field("Client secret"), CLIENT_SECRET);
    await user.click(screen.getByRole("button", { name: "Save client" }));
    await waitFor(() => expect(save).toHaveBeenCalledTimes(2));
    await screen.findByRole("alert");
    expect(save.mock.calls[1][0]).toEqual({ clientId: "typed-client-id", clientSecret: CLIENT_SECRET });
    expect(field("Client secret").value).toBe("");
    nowhereOnThePage(CLIENT_SECRET);
    await user.type(field("Client secret"), CLIENT_SECRET);
    await user.click(screen.getByRole("button", { name: "Back" }));
    nowhereOnThePage(CLIENT_SECRET);
    await user.click(await screen.findByRole("button", { name: /Google/ }));
    await user.click(screen.getByText("Enter the client id and secret instead"));
    expect(field("Client secret").value).toBe("");
    await user.type(field("Client secret"), CLIENT_SECRET);
    await cancel();
    await open(/Google/);
    expect(field("Client secret").value).toBe("");

    // The chosen file: the picker is empty again whether the file was taken or refused.
    const picker = field("Choose the downloaded file…") as HTMLInputElement;
    await user.upload(picker, new File([CLIENT_FILE], "client_secret.json", { type: "application/json" }));
    await waitFor(() => expect(save).toHaveBeenCalledTimes(3));
    await screen.findByRole("alert");
    expect(save.mock.calls[2][0]).toEqual({ file: CLIENT_FILE });
    expect([picker.value, picker.files?.length ?? 0]).toEqual(["", 0]);
    nowhereOnThePage(CLIENT_SECRET);
    await cancel();
    expect((await calendarSync.overview()).accounts).toEqual([]);
  });

  test("a Google account: client set up once, sign-in that waits and is cancelled, then connected", async () => {
    const user = userEvent.setup();
    await show();
    await user.click(screen.getByRole("button", { name: "Add account…" }));
    await user.click(await screen.findByRole("button", { name: /Google/ }));
    const setup = await screen.findByRole("dialog", { name: "Set up Google sign-in" });
    // Both APIs, since it is not known which one Google wants; and where a scope is typed in.
    expect(
      within(setup).getByText(
        /enable both the “CalDAV API” and the “Google Calendar API”\. It is not verified which of the two Google requires/,
      ),
    ).toBeTruthy();
    expect(within(setup).getByText(/paste it under “Manually add scopes”/)).toBeTruthy();
    expect(within(setup).getByText(/Desktop app/)).toBeTruthy();
    expect(within(setup).getByText(/written without access to Google's console/)).toBeTruthy();
    const save = within(setup).getByRole("button", { name: "Save client" }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);

    // A file that is not a client's is refused, and the field is emptied all the same.
    const pasted = within(setup).getByLabelText("Or paste the file's contents") as HTMLTextAreaElement;
    await user.click(pasted);
    await user.paste("{}");
    await user.click(save);
    expect((await within(setup).findByRole("alert")).textContent).toMatch(
      /not the file of a "Desktop app" OAuth client/,
    );
    expect(pasted.value).toBe("");
    await user.click(pasted);
    await user.paste(CLIENT_FILE);
    await user.click(save);

    const signIn = await screen.findByRole("dialog", { name: "Sign in with Google" });
    nowhereOnThePage(CLIENT_SECRET);
    expect(within(signIn).getByText(/unverified app/)).toBeTruthy();
    await user.type(within(signIn).getByLabelText("Google address"), "ada@example.com");
    await hook("hold_sign_in");
    await user.click(within(signIn).getByRole("button", { name: "Sign in with Google" }));

    const waiting = await screen.findByRole("dialog", { name: "Waiting for your browser" });
    // The focus is on the one button there, not lost with the one that was pressed.
    expect(document.activeElement).toBe(within(waiting).getByRole("button", { name: "Cancel sign-in" }));
    expect(within(waiting).getByRole("status").textContent).toMatch(/waits up to five minutes/);
    expect(within(waiting).getByRole("status").textContent).toMatch(/blocked or not allowed/);
    // Only Cancel is offered, and Escape does not close a wait.
    expect(
      (within(waiting).getAllByRole("button") as HTMLButtonElement[])
        .filter((button) => !button.disabled)
        .map((button) => button.textContent),
    ).toEqual(["Cancel sign-in"]);
    await user.keyboard("{Escape}");
    expect(screen.getByRole("dialog", { name: "Waiting for your browser" })).toBeTruthy();
    await user.click(within(waiting).getByRole("button", { name: "Cancel sign-in" }));
    const again = await screen.findByRole("dialog", { name: "Sign in with Google" });
    expect((await within(again).findByRole("alert")).textContent).toBe("The sign-in was cancelled.");
    expect((await calendarSync.overview()).accounts).toEqual([]);

    await hook("hold_sign_in", { value: false });
    await user.click(within(again).getByRole("button", { name: "Sign in with Google" }));
    const choose = await screen.findByRole("dialog", { name: "Choose calendars to sync" });
    await user.click(within(choose).getByRole("button", { name: "Not now" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(within(account("ada@example.com")).getByText("Not synced yet")).toBeTruthy();
    // The client is listed by its id, never its secret, and can't be forgotten while an account uses it.
    const client = screen.getByRole("region", { name: "Google sign-in client" });
    expect(within(client).getByText("test-client-id")).toBeTruthy();
    await user.click(within(client).getByRole("button", { name: "Forget this client" }));
    expect((await screen.findByRole("alert")).textContent).toMatch(/remove that account first/);
  });

  test("the client's id and secret can be typed, and closing a waiting sign-in ends the wait", async () => {
    const user = userEvent.setup();
    const view = await show();
    await user.click(screen.getByRole("button", { name: "Add account…" }));
    await user.click(await screen.findByRole("button", { name: /Google/ }));
    await user.click(screen.getByText("Enter the client id and secret instead"));
    await user.type(screen.getByLabelText("Client id"), "typed-client-id");
    const secret = screen.getByLabelText("Client secret") as HTMLInputElement;
    expect(secret.type).toBe("password");
    await user.type(secret, CLIENT_SECRET);
    await user.click(screen.getByRole("button", { name: "Save client" }));
    const signIn = await screen.findByRole("dialog", { name: "Sign in with Google" });
    nowhereOnThePage(CLIENT_SECRET);
    await user.type(within(signIn).getByLabelText("Google address"), "ada@example.com");
    await hook("hold_sign_in");
    await user.click(within(signIn).getByRole("button", { name: "Sign in with Google" }));
    await screen.findByRole("dialog", { name: "Waiting for your browser" });
    await waitFor(async () => expect((await calendarSync.overview()).signing_in).toBe(true));
    view.unmount();
    await waitFor(async () => expect((await calendarSync.overview()).signing_in).toBe(false));
    await hook("hold_sign_in", { value: false });
  });

  test("a chosen client file is sent at once and not kept", async () => {
    const user = userEvent.setup();
    await show();
    await user.click(screen.getByRole("button", { name: "Add account…" }));
    await user.click(await screen.findByRole("button", { name: /Google/ }));
    const input = screen.getByLabelText("Choose the downloaded file…") as HTMLInputElement;
    const file = new File([CLIENT_FILE], "client_secret.json", { type: "application/json" });
    await user.upload(input, file);
    await screen.findByRole("dialog", { name: "Sign in with Google" });
    expect((await calendarSync.overview()).google_client).toEqual({ client_id: "test-client-id", ready: true });
    nowhereOnThePage(CLIENT_SECRET);
  });
});

describe("the account list", () => {
  test("a calendar that never synced is looked into before it is switched on", async () => {
    const user = userEvent.setup();
    await connect();
    await show();
    const card = account("iCloud");
    expect(within(card).getByText("Not synced yet")).toBeTruthy();
    expect(within(card).getByText("CalDAV · ada@example.com")).toBeTruthy();
    await user.click(within(card).getByRole("switch", { name: "Sync Work" }));
    const dialog = await screen.findByRole("dialog", { name: "Sync “Work”?" });
    expect(within(dialog).getByText("2 events would be added to Mosaic.")).toBeTruthy();
    expect(
      within(within(dialog).getByRole("list", { name: "Events that would be added" })).getAllByRole("listitem"),
    ).toHaveLength(2);
    await user.click(within(dialog).getByRole("button", { name: "Not now" }));
    expect(await events()).toEqual([]);

    await user.click(within(card).getByRole("switch", { name: "Sync Work" }));
    await user.click(await screen.findByRole("button", { name: "Switch on and sync" }));
    await waitFor(() =>
      expect(within(account("iCloud")).getByRole("switch", { name: "Sync Work" }).getAttribute("aria-checked")).toBe(
        "true",
      ),
    );
    expect(await events()).toHaveLength(2);

    // Read-only in Mosaic, then off again: no dialog for a calendar that has synced.
    await user.click(within(account("iCloud")).getByRole("checkbox", { name: /Read-only in Mosaic/ }));
    await waitFor(async () =>
      expect((await calendarSync.overview()).accounts[0].calendars[1]).toMatchObject({ user_read_only: true }),
    );
    await user.click(within(account("iCloud")).getByRole("switch", { name: "Sync Work" }));
    await waitFor(async () =>
      expect((await calendarSync.overview()).accounts[0].calendars[1]).toMatchObject({ enabled: false }),
    );
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  test("a preview that fails still lets the calendar be switched on", async () => {
    const user = userEvent.setup();
    await connect();
    await show();
    vi.spyOn(calendarSync, "preview").mockRejectedValueOnce({
      code: "io",
      message: "the calendar server didn't answer",
    });
    await user.click(screen.getByRole("switch", { name: "Sync Personal" }));
    const dialog = await screen.findByRole("dialog", { name: "Sync “Personal”?" });
    expect(within(dialog).getByText(/couldn't look into the calendar/)).toBeTruthy();
    expect(within(dialog).getByRole("alert").textContent).toBe("The calendar server didn't answer.");
  });

  test("a dialog opened by a click gives focus back to its button, also where a click focuses nothing", async () => {
    // WebKit on macOS (the app's WKWebView) doesn't focus a clicked button: `fireEvent.click`
    // clicks the same way, without moving focus.
    const user = userEvent.setup();
    laidOut();
    await connectAndSync();
    await hook("server_removes", { calendar: "Personal", count: 3 });
    await calendarSync.now();
    await show();
    const review = within(account("iCloud")).getByRole("button", { name: "Review…" });
    expect(document.activeElement).not.toBe(review);
    fireEvent.click(review);
    const dialog = await screen.findByRole("dialog", { name: "3 events would be deleted" });
    await waitFor(() =>
      expect(document.activeElement).toBe(within(dialog).getByRole("button", { name: "Keep the events" })),
    );
    await user.keyboard("{Enter}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() =>
      expect(document.activeElement).toBe(within(account("iCloud")).getByRole("button", { name: "Review…" })),
    );
    // The same for Add account.
    const add = screen.getByRole("button", { name: "Add account…" });
    fireEvent.click(add);
    await screen.findByRole("dialog");
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "Add account…" })));

    // A switch that opens a dialog, while something else has focus: focus comes back to the switch.
    const work = within(account("iCloud")).getByRole("switch", { name: "Sync Work" });
    screen.getByRole("button", { name: "Add account…" }).focus();
    fireEvent.click(work);
    await screen.findByRole("dialog", { name: "Sync “Work”?" });
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() =>
      expect(document.activeElement).toBe(within(account("iCloud")).getByRole("switch", { name: "Sync Work" })),
    );

    // An action of the More menu: focus comes back to the menu's button.
    fireEvent.click(within(account("iCloud")).getByRole("button", { name: "More" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Remove account…" }));
    await screen.findByRole("dialog", { name: "Remove iCloud?" });
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() =>
      expect(document.activeElement).toBe(within(account("iCloud")).getByRole("button", { name: "More" })),
    );
  });

  test("the deletion guard asks, and the default is to keep the events", async () => {
    const user = userEvent.setup();
    laidOut();
    const { calendar } = await connectAndSync();
    await hook("server_removes", { calendar: "Personal", count: 3 });
    await calendarSync.now();
    await show();
    const card = account("iCloud");
    expect(within(card).getByText("Waiting for you: deletions are held back.")).toBeTruthy();
    expect(
      within(card).getByText(
        /The calendar account no longer has 3 of the 3 events in “Personal”\. Syncing would move them to Mosaic's Trash\. Nothing was deleted\./,
      ),
    ).toBeTruthy();
    await user.click(within(card).getByRole("button", { name: "Review…" }));
    const dialog = await screen.findByRole("dialog", { name: "3 events would be deleted" });
    const list = within(dialog).getByRole("list", { name: "Events that would be deleted" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(3);
    // The list is shown in full in the dialog's body, never folded away, while the confirm button is.
    expect(within(dialog).getByRole("button", { name: "Move 3 events to Trash" })).toBeTruthy();
    expect(list.closest("details")).toBeNull();
    expect(list.parentElement?.classList.contains("mds-dialog-body")).toBe(true);
    const keep = within(dialog).getByRole("button", { name: "Keep the events" });
    await waitFor(() => expect(document.activeElement).toBe(keep));
    // Enter on the focused default keeps everything.
    await user.keyboard("{Enter}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    // Kept: "Review…" is still there, and focus is back on it.
    expect(document.activeElement).toBe(within(account("iCloud")).getByRole("button", { name: "Review…" }));
    expect((await events()).filter((item) => item.trashed_at)).toEqual([]);
    expect((await calendarSync.overview()).accounts[0].calendars[0].needs_confirmation).not.toBeNull();

    await user.click(within(account("iCloud")).getByRole("button", { name: "Review…" }));
    await user.click(await screen.findByRole("button", { name: "Move 3 events to Trash" }));
    await waitFor(async () => expect((await events()).filter((item) => item.trashed_at)).toHaveLength(3));
    await waitFor(() => expect(within(account("iCloud")).queryByRole("button", { name: "Review…" })).toBeNull());
    expect((await calendarSync.overview()).accounts[0].calendars[0]).toMatchObject({
      id: calendar.id,
      needs_confirmation: null,
    });
    // "Review…" went with the deletions: focus is on the account's card, not lost to the page.
    expect(document.activeElement).toBe(within(account("iCloud")).getByRole("heading", { name: "iCloud" }));
  });

  test("a report that changes while its dialog is open shows the new numbers in place, and a late click confirms nothing", async () => {
    const user = userEvent.setup();
    laidOut();
    await connect();
    await hook("server_adds", { calendar: "Personal", count: 27, title: "Standup" });
    const personal = (await calendarSync.overview()).accounts[0].calendars.find((item) => item.name === "Personal")!;
    await calendarSync.setCalendar(personal.id, { enabled: true });
    await hook("server_removes", { calendar: "Personal", count: 12 });
    await calendarSync.now();
    await show();
    const sent = vi.spyOn(calendarSync, "confirmDeletions");
    await user.click(within(account("iCloud")).getByRole("button", { name: "Review…" }));
    const dialog = await screen.findByRole("dialog", { name: "12 events would be deleted" });
    const shown = (await calendarSync.overview()).accounts[0].calendars.find((item) => item.id === personal.id)!
      .needs_confirmation!;
    // A live region is there, empty, before anything changes: what it says later is read out.
    const live = within(dialog)
      .getAllByRole("status")
      .find((region) => region.getAttribute("aria-atomic") === "true")!;
    expect(live.textContent).toBe("");

    // While the person reads "12 events", a timed pass finds that everything is gone.
    await hook("server_removes", { calendar: "Personal", count: 18 });
    await calendarSync.now();
    // The same dialog now asks about 30, says why, and has the focus on keeping them.
    await within(dialog).findByText(
      "The deletions waiting changed while you were looking at them. Nothing was deleted. These are the ones waiting now: 30 events.",
    );
    expect(dialog.isConnected).toBe(true);
    expect(live.isConnected).toBe(true);
    expect(live.textContent).toContain("These are the ones waiting now: 30 events.");
    expect(screen.getByRole("dialog", { name: "30 events would be deleted" })).toBe(dialog);
    const keep = within(dialog).getByRole("button", { name: "Keep the events" });
    await waitFor(() => expect(document.activeElement).toBe(keep));
    // A click that was already on its way lands on the same button and confirms nothing.
    await user.click(within(dialog).getByRole("button", { name: "Move 30 events to Trash" }));
    expect(sent).not.toHaveBeenCalled();
    expect((await events()).filter((item) => item.trashed_at)).toEqual([]);
    // The backend refuses a confirmation of the 12 all the same.
    await expect(calendarSync.confirmDeletions(personal.id, shown.at, shown.deletions)).rejects.toMatchObject({
      code: "conflict",
    });
    sent.mockClear();

    // A moment later, confirming names what waits now.
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + 2000);
    await user.click(within(dialog).getByRole("button", { name: "Move 30 events to Trash" }));
    await waitFor(async () => expect((await events()).filter((item) => item.trashed_at)).toHaveLength(30));
    const current = sent.mock.calls.at(-1)!;
    expect(current.slice(0, 3)).toEqual([personal.id, expect.not.stringMatching(`^${shown.at}$`), 30]);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  test("a confirmation the backend refuses keeps the dialog open and says why inside it", async () => {
    const user = userEvent.setup();
    await connectAndSync();
    await hook("server_removes", { calendar: "Personal", count: 3 });
    await calendarSync.now();
    await show();
    await user.click(within(account("iCloud")).getByRole("button", { name: "Review…" }));
    const dialog = await screen.findByRole("dialog", { name: "3 events would be deleted" });
    vi.spyOn(calendarSync, "confirmDeletions").mockRejectedValueOnce(err("conflict", GUARD_CHANGED));
    await user.click(within(dialog).getByRole("button", { name: "Move 3 events to Trash" }));
    expect(await within(dialog).findByText(sentence(GUARD_CHANGED))).toBeTruthy();
    expect(dialog.isConnected).toBe(true);
    expect((await events()).filter((item) => item.trashed_at)).toEqual([]);
  });

  test("a report that is no longer waiting says so in its dialog", async () => {
    const user = userEvent.setup();
    await connectAndSync();
    await hook("server_removes", { calendar: "Personal", count: 3 });
    await calendarSync.now();
    await show();
    await user.click(within(account("iCloud")).getByRole("button", { name: "Review…" }));
    const dialog = await screen.findByRole("dialog", { name: "3 events would be deleted" });
    await hook("calendar", { calendar: "Personal", set: { needs_confirmation: null } });
    expect(
      await within(dialog).findByText("The deletions you were looking at are no longer waiting. Nothing was deleted."),
    ).toBeTruthy();
    expect(screen.getByRole("dialog", { name: "No deletions are waiting" })).toBe(dialog);
    expect(within(dialog).queryByRole("button", { name: /Trash/ })).toBeNull();
    await user.click(within(dialog).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  test("deletions held again after the dialog said none wait come into it, and a late click confirms nothing", async () => {
    const user = userEvent.setup();
    const { calendar } = await connectAndSync();
    await hook("server_removes", { calendar: "Personal", count: 3 });
    await calendarSync.now();
    await show();
    const sent = vi.spyOn(calendarSync, "confirmDeletions");
    await user.click(within(account("iCloud")).getByRole("button", { name: "Review…" }));
    const dialog = await screen.findByRole("dialog", { name: "3 events would be deleted" });
    await hook("calendar", { calendar: "Personal", set: { needs_confirmation: null } });
    await within(dialog).findByText("The deletions you were looking at are no longer waiting. Nothing was deleted.");

    // The next pass holds them back again: the same dialog shows them, with focus on keeping.
    await calendarSync.now();
    await within(dialog).findByText(
      "The deletions waiting changed while you were looking at them. Nothing was deleted. These are the ones waiting now: 3 events.",
    );
    expect(screen.getByRole("dialog", { name: "3 events would be deleted" })).toBe(dialog);
    const keep = within(dialog).getByRole("button", { name: "Keep the events" });
    await waitFor(() => expect(document.activeElement).toBe(keep));
    await user.click(within(dialog).getByRole("button", { name: "Move 3 events to Trash" }));
    expect(sent).not.toHaveBeenCalled();

    // Once the person had a moment to read them, Delete answers the report on the screen.
    const held = (await calendarSync.overview()).accounts[0].calendars[0].needs_confirmation!;
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + 2000);
    await user.click(within(dialog).getByRole("button", { name: "Move 3 events to Trash" }));
    await waitFor(async () => expect((await events()).filter((item) => item.trashed_at)).toHaveLength(3));
    expect(sent.mock.calls.at(-1)!.slice(0, 3)).toEqual([calendar.id, held.at, 3]);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  test("a held deletion of Mosaic's Trash says the other direction, and how many more", async () => {
    const user = userEvent.setup();
    await connectAndSync();
    await hook("calendar", {
      calendar: "Personal",
      set: {
        needs_confirmation: {
          direction: "push",
          deletions: 25,
          total: 30,
          at: "2026-11-02T09:00:00Z",
          titles: ["One", "", "Three"],
        },
      },
    });
    await show();
    expect(
      screen.getByText(
        /25 of the 30 events in “Personal” are in Mosaic's Trash\. Syncing would delete them from the calendar account\./,
      ),
    ).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Review…" }));
    const dialog = await screen.findByRole("dialog", { name: "25 events would be deleted" });
    expect(within(dialog).getByRole("button", { name: "Delete 25 events from the account" })).toBeTruthy();
    expect(within(dialog).getByText("(no title)")).toBeTruthy();
    expect(within(dialog).getByText("and 22 more")).toBeTruthy();
  });

  test("a pass that takes time shows as Syncing…, takes one more request, and ends up to date", async () => {
    const user = userEvent.setup();
    const { account: connected } = await connectAndSync();
    await show();
    await hook("hold_pass");
    const asked = vi.spyOn(calendarSync, "now");
    await user.click(within(account("iCloud")).getByRole("button", { name: "Sync now" }));
    expect(await within(account("iCloud")).findByText("Syncing…")).toBeTruthy();
    // The account's own button waits for the pass; "Sync all now" asks, and is queued behind it.
    expect((within(account("iCloud")).getByRole("button", { name: "Sync now" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    await waitFor(() =>
      expect((screen.getByRole("button", { name: "Sync all now" }) as HTMLButtonElement).disabled).toBe(false),
    );
    await user.click(screen.getByRole("button", { name: "Sync all now" }));
    await waitFor(() => expect(asked).toHaveBeenCalledTimes(2));
    expect(await asked.mock.results[1].value).toEqual({ started: [], queued: [connected.id] });
    // The first pass ends: the queued one runs, so the account is still syncing.
    await hook("finish_pass");
    await waitFor(async () => expect((await calendarSync.overview()).accounts[0].running).toBe(true));
    expect(within(account("iCloud")).getByText("Syncing…")).toBeTruthy();
    await hook("finish_pass");
    expect(await within(account("iCloud")).findByText("Up to date")).toBeTruthy();
    expect((within(account("iCloud")).getByRole("button", { name: "Sync now" }) as HTMLButtonElement).disabled).toBe(
      false,
    );
  });

  test("an overview answered late does not replace a newer one: Syncing… does not stick", async () => {
    await connectAndSync();
    await show();
    // The answers to the next two questions are held, to be given in the wrong order.
    const real = calendarSync.overview.bind(calendarSync);
    const held: (() => void)[] = [];
    const overview = vi.spyOn(calendarSync, "overview").mockImplementation(async () => {
      const answer = await real();
      await new Promise<void>((release) => held.push(release));
      return answer;
    });
    await hook("hold_pass");
    // A pass starts: asked while it runs, the overview says "running".
    await calendarSync.now();
    await waitFor(() => expect(held).toHaveLength(1));
    // It ends: asked again, the overview says it is over.
    await hook("finish_pass");
    await waitFor(() => expect(held).toHaveLength(2));
    const older = overview.mock.results[0].value as Promise<unknown>;
    overview.mockRestore();
    // The newer answer arrives first, the older one after it.
    held[1]();
    expect(await within(account("iCloud")).findByText("Up to date")).toBeTruthy();
    held[0]();
    // The older answer has been given, and what the view does with it has been rendered.
    await act(async () => void (await older));
    expect(within(account("iCloud")).queryByText("Syncing…")).toBeNull();
    expect(within(account("iCloud")).getByText("Up to date")).toBeTruthy();
    expect((within(account("iCloud")).getByRole("button", { name: "Sync now" }) as HTMLButtonElement).disabled).toBe(
      false,
    );
  });

  test("a pass that ends while the deletion dialog is open and found more shows the new numbers in it", async () => {
    const user = userEvent.setup();
    laidOut();
    await connect();
    await hook("server_adds", { calendar: "Personal", count: 27, title: "Standup" });
    const personal = (await calendarSync.overview()).accounts[0].calendars.find((item) => item.name === "Personal")!;
    await calendarSync.setCalendar(personal.id, { enabled: true });
    await hook("server_removes", { calendar: "Personal", count: 12 });
    await calendarSync.now();
    await show();
    await user.click(within(account("iCloud")).getByRole("button", { name: "Review…" }));
    const dialog = await screen.findByRole("dialog", { name: "12 events would be deleted" });
    // A timed pass starts and is still running: what waits has not changed, and the dialog stays.
    await hook("hold_pass");
    await calendarSync.now();
    await hook("server_removes", { calendar: "Personal", count: 18 });
    expect((await calendarSync.overview()).accounts[0].running).toBe(true);
    await waitFor(() => expect(screen.getByText("Syncing…", { ignore: "[hidden]" })).toBeTruthy());
    expect(dialog.isConnected).toBe(true);
    expect(within(dialog).getByRole("button", { name: "Move 12 events to Trash" })).toBeTruthy();
    // It ends with another report: the same dialog asks about the 30, and pressing at once
    // confirms nothing.
    await hook("finish_pass");
    expect(
      await within(dialog).findByText(/changed while you were looking at them\. Nothing was deleted\./),
    ).toBeTruthy();
    expect(screen.getByRole("dialog", { name: "30 events would be deleted" })).toBe(dialog);
    // Passes run at once again, so a confirmation sent now would delete at once.
    await hook("hold_pass", { value: false });
    const sent = vi.spyOn(calendarSync, "confirmDeletions");
    await user.click(within(dialog).getByRole("button", { name: "Move 30 events to Trash" }));
    expect(sent).not.toHaveBeenCalled();
    expect((await events()).filter((item) => item.trashed_at)).toEqual([]);
    expect(dialog.isConnected).toBe(true);
  });

  test("an account whose password was refused is reconnected, and the field never keeps one", async () => {
    const user = userEvent.setup();
    await connectAndSync();
    await hook("account", {
      set: { status: "needs_credentials", status_detail: "the calendar server refused the sign-in" },
    });
    await show();
    const card = account("iCloud");
    expect(within(card).getByText("Needs your password")).toBeTruthy();
    expect(within(card).getByText("The calendar server refused the sign-in.")).toBeTruthy();
    expect(within(card).queryByRole("button", { name: "Sync now" })).toBeNull();
    await user.click(within(card).getByRole("button", { name: "Reconnect" }));
    // Typed and given up: the dialog opens empty the next time.
    const first = await screen.findByRole("dialog", { name: "Password for iCloud" });
    await user.type(within(first).getByLabelText("App password"), PASSWORD);
    await user.click(within(first).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    nowhereOnThePage(PASSWORD);
    await user.click(within(account("iCloud")).getByRole("button", { name: "Reconnect" }));
    const dialog = await screen.findByRole("dialog", { name: "Password for iCloud" });
    const field = within(dialog).getByLabelText("App password") as HTMLInputElement;
    expect(field.value).toBe("");
    await user.type(field, "wrong");
    await user.click(within(dialog).getByRole("button", { name: "Save and sync" }));
    expect((await within(dialog).findByRole("alert")).textContent).toBe("The calendar server refused the sign-in.");
    expect(field.value).toBe("");
    await user.type(field, PASSWORD);
    await user.keyboard("{Enter}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    nowhereOnThePage(PASSWORD);
    expect(within(account("iCloud")).getByText("Up to date")).toBeTruthy();
    expect(within(account("iCloud")).getByRole("button", { name: "Sync now" })).toBeTruthy();
  });

  test("a Google account that needs signing in again waits for the browser, and can be cancelled", async () => {
    const user = userEvent.setup();
    const google = await connectGoogle();
    await hook("account", { id: google.id, set: { status: "needs_credentials" } });
    await show();
    const card = account("Google");
    expect(within(card).getByText("Needs you to sign in again")).toBeTruthy();
    await hook("hold_sign_in");
    await user.click(within(card).getByRole("button", { name: "Reconnect" }));
    const waiting = await screen.findByRole("dialog", { name: "Waiting for your browser" });
    expect(within(waiting).getByRole("status").textContent).toMatch(/up to five minutes/);
    await user.click(within(waiting).getByRole("button", { name: "Cancel sign-in" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect((await screen.findByRole("alert")).textContent).toBe("The sign-in was cancelled.");
    expect(within(account("Google")).getByText("Needs you to sign in again")).toBeTruthy();

    await hook("hold_sign_in", { value: false });
    await user.click(within(account("Google")).getByRole("button", { name: "Reconnect" }));
    await waitFor(() => expect(within(account("Google")).queryByRole("button", { name: "Reconnect" })).toBeNull());
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  test("on a Mac whose Keychain has no password, Reconnect asks for it and nothing is imported twice", async () => {
    const user = userEvent.setup();
    await connectAndSync();
    const before = (await events()).map((event) => event.id);
    expect(before).toHaveLength(3);
    // The vault was opened on another Mac: the next pass finds no password to send.
    await hook("keychain_lost");
    await calendarSync.now();
    await show();
    const card = account("iCloud");
    expect(within(card).getByText("Needs your password")).toBeTruthy();
    expect(
      within(card).getByText("This calendar account's password is not in this Mac's Keychain; enter it again."),
    ).toBeTruthy();
    // No wait and no failure: nothing was asked of the server.
    expect(within(card).queryByText(/tries again/)).toBeNull();
    expect(within(card).queryByRole("button", { name: "Sync now" })).toBeNull();
    await user.click(within(card).getByRole("button", { name: "Reconnect" }));
    const dialog = await screen.findByRole("dialog", { name: "Password for iCloud" });
    expect(dialog.textContent).toContain("is not in this Mac's Keychain");
    expect(dialog.textContent).toContain("calendars and events stay as they are");
    const field = within(dialog).getByLabelText("App password") as HTMLInputElement;
    await user.type(field, PASSWORD);
    await user.keyboard("{Enter}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(within(account("iCloud")).getByText("Up to date")).toBeTruthy();
    expect((await events()).map((event) => event.id)).toEqual(before);
    expect(screen.getAllByRole("article")).toHaveLength(1);
  });

  test("a Google account whose client is not in the Keychain is led to the client, then to the sign-in", async () => {
    const user = userEvent.setup();
    laidOut();
    const google = await connectGoogle();
    await calendarSync.setCalendar(google.calendars[0].id, { enabled: true });
    const before = (await events()).map((event) => event.id);
    await hook("keychain_lost");
    await calendarSync.now();
    await show();
    const card = account("Google");
    expect(within(card).getByText("Needs you to sign in again")).toBeTruthy();
    expect(
      within(card).getByText(/^The Google sign-in client this account signed in with is not in this Mac's Keychain/),
    ).toBeTruthy();
    // The client's own group says the same, and offers the same way in.
    expect(screen.getByText(/Its secret is not in this Mac's Keychain\./)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Set up the client again…" })).toBeTruthy();
    const reauthorize = vi.spyOn(calendarSync, "reauthorize");
    await hook("hold_sign_in");
    await user.click(within(card).getByRole("button", { name: "Reconnect" }));
    // Not the browser yet: the client first, without the steps of a first setup.
    const client = await screen.findByRole("dialog", { name: "Set up the Google sign-in client again" });
    expect(reauthorize).not.toHaveBeenCalled();
    expect(client.textContent).toContain("which Google needs to sign in again");
    expect(within(client).queryByText(/make a project/)).toBeNull();
    expect(within(client).queryByRole("button", { name: "Back" })).toBeNull();
    const pasted = within(client).getByLabelText("Or paste the file's contents") as HTMLTextAreaElement;
    await user.click(pasted);
    await user.paste(CLIENT_FILE);
    await user.click(within(client).getByRole("button", { name: "Save client" }));
    // Saved: straight on to the sign-in the account was waiting for.
    const waiting = await screen.findByRole("dialog", { name: "Waiting for your browser" });
    expect(reauthorize).toHaveBeenCalledWith(google.id);
    nowhereOnThePage(CLIENT_SECRET);
    expect(within(waiting).getByRole("status").textContent).toMatch(/calendars and events stay as they are/);
    await hook("finish_sign_in");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(within(account("Google")).queryByRole("button", { name: "Reconnect" })).toBeNull());
    expect((await events()).map((event) => event.id)).toEqual(before);
    expect(screen.getAllByRole("article")).toHaveLength(1);
    expect(screen.getByText(/Its secret is in your Keychain\./)).toBeTruthy();
  });

  test("the client can be set up again from its own group, and cancelling changes nothing", async () => {
    const user = userEvent.setup();
    laidOut();
    await connectGoogle();
    await hook("keychain_lost");
    await show();
    await user.click(screen.getByRole("button", { name: "Set up the client again…" }));
    const client = await screen.findByRole("dialog", { name: "Set up the Google sign-in client again" });
    await user.click(within(client).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.getByRole("button", { name: "Set up the client again…" })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Set up the client again…" }));
    const again = await screen.findByRole("dialog", { name: "Set up the Google sign-in client again" });
    await user.click(within(again).getByLabelText("Or paste the file's contents"));
    await user.paste(CLIENT_FILE);
    await user.click(within(again).getByRole("button", { name: "Save client" }));
    // No account was waiting: the dialog closes, and no sign-in starts by itself.
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.queryByRole("button", { name: "Set up the client again…" })).toBeNull();
  });

  test("leaving Settings while a Google account waits for the browser ends the wait", async () => {
    const user = userEvent.setup();
    const google = await connectGoogle();
    await hook("account", { id: google.id, set: { status: "needs_credentials" } });
    const view = await show();
    await hook("hold_sign_in");
    const cancel = vi.spyOn(calendarSync, "cancelSignIn");
    await user.click(within(account("Google")).getByRole("button", { name: "Reconnect" }));
    await screen.findByRole("dialog", { name: "Waiting for your browser" });
    expect((await calendarSync.overview()).signing_in).toBe(true);
    view.unmount();
    expect(cancel).toHaveBeenCalledTimes(1);
    await waitFor(async () => expect((await calendarSync.overview()).signing_in).toBe(false));
    // Nothing was signed in, and a sign-in can start again.
    expect((await calendarSync.overview()).accounts[0].status).toBe("needs_credentials");

    // A wait that ended by itself is not cancelled a second time when the section goes away.
    cancel.mockClear();
    await hook("hold_sign_in", { value: false });
    const again = await show();
    await user.click(within(account("Google")).getByRole("button", { name: "Reconnect" }));
    await waitFor(() => expect(within(account("Google")).queryByRole("button", { name: "Reconnect" })).toBeNull());
    again.unmount();
    expect(cancel).not.toHaveBeenCalled();
  });

  test("an account waiting for setup says what is missing and that it retries by itself", async () => {
    const user = userEvent.setup();
    await connectAndSync();
    await hook("account", {
      set: {
        status: "needs_setup",
        status_detail: "Enable the CalDAV API and the Google Calendar API in your Google Cloud project",
        // Hours away, as after several failed passes: "Try now" must not wait for it.
        retry_at: new Date(Date.now() + 5 * 3_600_000).toISOString(),
      },
    });
    await show();
    const card = account("iCloud");
    expect(within(card).getByText("Waiting for setup")).toBeTruthy();
    expect(
      within(card).getByText(
        /Enable the CalDAV API and the Google Calendar API in your Google Cloud project\. Mosaic tries again by itself at .*; Try now tries at once\./,
      ),
    ).toBeTruthy();
    await user.click(within(card).getByRole("button", { name: "Try now" }));
    await waitFor(() => expect(within(account("iCloud")).getByText("Up to date")).toBeTruthy());
  });

  test("Sync now does not cut short a wait the server asked for, and the card says whose wait it is", async () => {
    const user = userEvent.setup();
    await connectAndSync();
    await hook("account", {
      set: {
        last_error: "the calendar server is busy and asked Mosaic to wait",
        retry_at: new Date(Date.now() + 600_000).toISOString(),
        retry_asked_by_server: true,
      },
    });
    await show();
    const said = /The server asked Mosaic to wait: it tries again at .*, and Sync now does not try sooner\./;
    expect(within(account("iCloud")).getByText(said)).toBeTruthy();
    await user.click(within(account("iCloud")).getByRole("button", { name: "Sync now" }));
    await waitFor(() => expect(within(account("iCloud")).getByRole("button", { name: "Sync now" })).toBeTruthy());
    expect(within(account("iCloud")).getByText("Last sync failed")).toBeTruthy();
    expect(within(account("iCloud")).getByText(said)).toBeTruthy();
    // The server said it is busy without saying how long: the button waits a minute after that.
    await hook("account", {
      set: {
        last_error: "the calendar server is busy",
        retry_asked_by_server: false,
        person_retry_at: new Date(Date.now() + 60_000).toISOString(),
      },
    });
    const busy =
      /Mosaic tries again by itself at .*; Sync now tries from .*, a minute after the server said it was busy\./;
    expect(await within(account("iCloud")).findByText(busy)).toBeTruthy();
    await user.click(within(account("iCloud")).getByRole("button", { name: "Sync now" }));
    await waitFor(() => expect(within(account("iCloud")).getByRole("button", { name: "Sync now" })).toBeTruthy());
    expect(within(account("iCloud")).getByText("Last sync failed")).toBeTruthy();
    // Mosaic's own wait is the one the button skips.
    await hook("account", {
      set: { last_error: "the calendar server didn't answer", retry_asked_by_server: false, person_retry_at: null },
    });
    await screen.findByText(/Mosaic tries again by itself at .*; Sync now tries at once\./);
    await user.click(within(account("iCloud")).getByRole("button", { name: "Sync now" }));
    await waitFor(() => expect(within(account("iCloud")).getByText("Up to date")).toBeTruthy());
  });

  test("a failed pass shows the error and when it is tried again; a calendar's own failure too", async () => {
    const user = userEvent.setup();
    await connectAndSync();
    await hook("account", {
      set: { last_error: "the calendar server didn't answer", retry_at: new Date(Date.now() + 600_000).toISOString() },
    });
    await hook("calendar", { calendar: "Personal", set: { last_error: "the server refused the report" } });
    await hook("calendar", { calendar: "Work", set: { missing: true } });
    await show();
    const card = account("iCloud");
    expect(within(card).getByText("Last sync failed")).toBeTruthy();
    expect(
      within(card).getByText(
        /The calendar server didn't answer\. Mosaic tries again by itself at .*; Sync now tries at once\./,
      ),
    ).toBeTruthy();
    expect(within(card).getByText("Last sync failed: The server refused the report.")).toBeTruthy();
    expect(within(card).getByText("The account no longer has this calendar. Its events stay in Mosaic.")).toBeTruthy();
    expect((within(card).getByRole("switch", { name: "Sync Work" }) as HTMLButtonElement).disabled).toBe(true);

    await hook("calendar", { calendar: "Personal", set: { cannot_read_changes: true } });
    await screen.findByText(/has refused several times to say what changed in “Personal”/);
    await user.click(screen.getByRole("button", { name: "List everything again" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "List everything again" })).toBeNull());
  });

  test("in another language the core's sentences are lines of their own, in English", async () => {
    const user = userEvent.setup();
    await connectAndSync();
    await hook("account", { set: { status: "needs_credentials", status_detail: "the sign-in has ended" } });
    await hook("calendar", { calendar: "Personal", set: { last_error: "the server refused the report" } });
    install({ language: "fr", translate: () => undefined });
    try {
      await show();
      const card = account("iCloud");
      expect(
        within(card).getByText("The calendar server refused the sign-in. Nothing is sent until you reconnect."),
      ).toBeTruthy();
      expect(within(card).getByText("The last sync failed.")).toBeTruthy();
      const english = [...card.querySelectorAll("[data-untranslated]")];
      expect(english.map((line) => [line.getAttribute("lang"), line.textContent])).toEqual([
        ["en", "The sign-in has ended."],
        ["en", "The server refused the report."],
      ]);
      // The password dialog gives the reason for the kind, not the core's English one.
      await user.click(within(card).getByRole("button", { name: "Reconnect" }));
      const dialog = await screen.findByRole("dialog", { name: "Password for iCloud" });
      expect(dialog.textContent).toContain("The calendar server refused the sign-in. The app password you enter");
      expect(dialog.textContent).not.toContain("The sign-in has ended.");
    } finally {
      install({ language: "en" });
    }
  });

  test("pausing, resuming and syncing everything", async () => {
    const user = userEvent.setup();
    await connectAndSync();
    await show();
    await user.click(within(account("iCloud")).getByRole("button", { name: "More" }));
    await user.click(await screen.findByRole("menuitem", { name: "Pause syncing" }));
    await waitFor(() => expect(within(account("iCloud")).getByText("Paused")).toBeTruthy());
    expect(within(account("iCloud")).getByText("Nothing is synced until you resume it.")).toBeTruthy();
    expect(within(account("iCloud")).queryByRole("button", { name: "Sync now" })).toBeNull();
    await user.click(within(account("iCloud")).getByRole("button", { name: "More" }));
    await user.click(await screen.findByRole("menuitem", { name: "Resume syncing" }));
    await waitFor(() => expect(within(account("iCloud")).getByText("Up to date")).toBeTruthy());

    const now = vi.spyOn(calendarSync, "now");
    await user.click(screen.getByRole("button", { name: "Sync all now" }));
    await user.click(within(account("iCloud")).getByRole("button", { name: "Sync now" }));
    await waitFor(() => expect(now).toHaveBeenCalledTimes(2));
    expect(now.mock.calls.map((call) => call[0] ?? null)).toEqual([null, expect.stringMatching(/^sync-account/)]);
  });

  test("an account that is syncing says so and is not started twice", async () => {
    await connectAndSync();
    const real = calendarSync.overview;
    vi.spyOn(calendarSync, "overview").mockImplementation(async () => {
      const overview = await real();
      return { ...overview, accounts: overview.accounts.map((item) => ({ ...item, running: true })) };
    });
    await show();
    expect(within(account("iCloud")).getByText("Syncing…")).toBeTruthy();
    expect((within(account("iCloud")).getByRole("button", { name: "Sync now" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
  });

  test("versions that sync replaced can be restored or dismissed", async () => {
    const user = userEvent.setup();
    await connectAndSync();
    const all = await events();
    const edit = async (title: string, mine: string, theirs: string) => {
      const event = all.find((item) => item.title === title)!;
      await api.updatePlannerEvent(event.id, {
        title: mine,
        description: "",
        location: "",
        meeting_url: null,
        participants: [],
        epic_id: null,
        color: null,
        all_day: event.all_day,
        start_value: event.start_value,
        end_value: event.end_value,
        timezone: "UTC",
        recurrence_rule: null,
        expected_revision: event.revision,
      });
      await hook("server_edits", { event_id: event.id, title: theirs });
    };
    await edit("Dentist", "Dentist (mine)", "Dentist (theirs)");
    await edit("Trip to Lisbon", "Trip (mine)", "Trip (theirs)");
    await calendarSync.now();
    await show();
    const list = await screen.findByRole("list", { name: "Versions that sync replaced" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(2);
    expect(within(list).getByText(/It is now called “Dentist \(theirs\)”\./)).toBeTruthy();
    expect(within(list).getAllByText(/changed in Mosaic and in the calendar account/)).toHaveLength(2);
    await user.click(within(list).getByRole("button", { name: "Restore Mosaic's version of Dentist (mine)" }));
    await waitFor(() => expect(within(list).getAllByRole("listitem")).toHaveLength(1));
    expect((await events()).some((item) => item.title === "Dentist (mine)")).toBe(true);
    await user.click(screen.getByRole("button", { name: "Dismiss Mosaic's version of Trip (mine)" }));
    await waitFor(() => expect(screen.queryByRole("list", { name: "Versions that sync replaced" })).toBeNull());
    expect((await events()).some((item) => item.title === "Trip (theirs)")).toBe(true);
  });

  test("changes the account's service can't take are counted on its card", async () => {
    const { calendar } = await connectAndSync();
    const walk = {
      title: "Walk",
      description: "",
      location: "",
      meeting_url: null,
      participants: [],
      epic_id: null,
      color: null,
      all_day: false,
      start_value: "2026-11-02T09:00:00Z",
      end_value: "2026-11-02T10:00:00Z",
      timezone: "UTC",
      recurrence_rule: null,
    };
    const first = await calendarSync.createEvent(walk, calendar.id),
      second = await calendarSync.createEvent({ ...walk, title: "Run" }, calendar.id);
    await show();
    expect(within(account("iCloud")).queryByText(/can't take/)).toBeNull();
    await act(() => hook("unsendable", { event_id: first.id, sentence: "it can't repeat this way" }));
    const one = "1 change CalDAV can't take was not sent. Open the event to see why; changing it tries again.";
    expect((await within(account("iCloud")).findByText(one)).getAttribute("data-tone")).toBe("warning");
    await act(() => hook("unsendable", { event_id: second.id, sentence: "it can't repeat this way" }));
    expect(
      await within(account("iCloud")).findByText(
        "2 changes CalDAV can't take were not sent. Open the event to see why; changing it tries again.",
      ),
    ).toBeTruthy();
  });

  test("recent activity is listed on request", async () => {
    const user = userEvent.setup();
    const { calendar } = await connectAndSync();
    await show();
    await user.click(screen.getByRole("button", { name: "Show recent activity" }));
    expect(await screen.findByText(/Nothing yet\./)).toBeTruthy();
    cleanup();

    await calendarSync.createEvent(
      {
        title: "Walk",
        description: "",
        location: "",
        meeting_url: null,
        participants: [],
        epic_id: null,
        color: null,
        all_day: false,
        start_value: "2026-11-02T09:00:00Z",
        end_value: "2026-11-02T10:00:00Z",
        timezone: "UTC",
        recurrence_rule: null,
      },
      calendar.id,
    );
    await calendarSync.now();
    await hook("server_removes", { calendar: "Personal", count: 4 });
    await calendarSync.now();
    await show();
    await user.click(screen.getByRole("button", { name: "Show recent activity" }));
    const log = await screen.findByRole("list", { name: "Recent sync activity" });
    expect(within(log).getByText(/Added to the account: Walk/)).toBeTruthy();
    expect(within(log).getByText(/Held back deletions: Personal/)).toBeTruthy();
    expect(within(log).getByText("held")).toBeTruthy();
    expect(within(log).getByText(/4 of 4 events/)).toBeTruthy();
  });

  test("removing an account asks what happens to its events, and keeps them by default", async () => {
    const user = userEvent.setup();
    await connectAndSync();
    await show();
    await user.click(within(account("iCloud")).getByRole("button", { name: "More" }));
    await user.click(await screen.findByRole("menuitem", { name: "Remove account…" }));
    const dialog = await screen.findByRole("dialog", { name: "Remove iCloud?" });
    // What removing does not undo: the app password is still valid where it was made.
    expect(
      within(dialog).getByText(
        /deletes its app password from your Keychain\. The app password still works at your provider until you revoke it there/,
      ),
    ).toBeTruthy();
    expect((within(dialog).getByRole("radio", { name: /Keep them/ }) as HTMLInputElement).checked).toBe(true);
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect((await calendarSync.overview()).accounts).toHaveLength(1);

    await user.click(within(account("iCloud")).getByRole("button", { name: "More" }));
    await user.click(await screen.findByRole("menuitem", { name: "Remove account…" }));
    await user.click(await screen.findByRole("radio", { name: /Move them to Mosaic's Trash/ }));
    await user.click(screen.getByRole("button", { name: "Remove account" }));
    await screen.findByText("No calendar account is connected to this vault.");
    expect((await events()).every((item) => item.trashed_at)).toBe(true);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  test("when Google doesn't confirm that access ended, the person is told where to end it", async () => {
    const user = userEvent.setup();
    const google = await connectGoogle();
    await hook("account", { id: google.id, set: { status_detail: "revoke-fails" } });
    await show();
    await user.click(within(account("Google")).getByRole("button", { name: "More" }));
    await user.click(await screen.findByRole("menuitem", { name: "Remove account…" }));
    expect(
      within(await screen.findByRole("dialog", { name: "Remove Google?" })).getByText(
        /The Google sign-in client stays, with its secret in your Keychain, until you choose Forget this client/,
      ),
    ).toBeTruthy();
    await user.click(await screen.findByRole("button", { name: "Remove account" }));
    expect(
      await screen.findByText(/You can remove Mosaic's access in your Google account, under Security/),
    ).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Dismiss this notice" }));
    expect(screen.queryByText(/remove Mosaic's access/)).toBeNull();
    // With no account left, the client can be forgotten.
    await user.click(screen.getByRole("button", { name: "Forget this client" }));
    await waitFor(() => expect(screen.queryByRole("region", { name: "Google sign-in client" })).toBeNull());
  });

  test("a vault that is a copy syncs nothing until the person says so", async () => {
    const user = userEvent.setup();
    await connectAndSync();
    await hook("vault_copy");
    await show();
    expect(screen.getByText(/This vault is a copy of the one its calendar accounts were connected in/)).toBeTruthy();
    for (const name of ["Add account…", "Sync all now", "Sync now"])
      expect((screen.getByRole("button", { name }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("switch", { name: "Sync Work" }) as HTMLButtonElement).disabled).toBe(true);
    await user.click(screen.getByRole("button", { name: "Sync from this copy" }));
    await waitFor(() => expect(screen.queryByText(/This vault is a copy/)).toBeNull());
    expect((screen.getByRole("button", { name: "Sync now" }) as HTMLButtonElement).disabled).toBe(false);
  });

  test("the list follows what happens outside it, and says when it can't be read", async () => {
    await show();
    await connect();
    await hook("account", { set: {} });
    expect(await screen.findByRole("article", { name: "iCloud" })).toBeTruthy();
    cleanup();

    vi.spyOn(calendarSync, "overview").mockRejectedValue({ code: "io", message: "the planner can't be read" });
    render(<CalendarAccounts />);
    expect((await screen.findByRole("alert")).textContent).toBe("The planner can't be read.");
    expect((screen.getByRole("button", { name: "Add account…" }) as HTMLButtonElement).disabled).toBe(true);
  });

  test("without a vault there is nothing to connect to", () => {
    useVault.setState({ vault: null });
    render(<CalendarAccounts />);
    expect(screen.getByText("Open a vault to connect calendar accounts.")).toBeTruthy();
  });
});
