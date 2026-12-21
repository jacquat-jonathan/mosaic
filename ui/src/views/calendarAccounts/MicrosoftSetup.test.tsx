// @vitest-environment jsdom
// Outlook / Microsoft 365 in Settings › Calendar accounts, against the in-memory backend: the app
// registration form, the sign-in and its waits, the read-only start of every Outlook calendar, and
// what removing an account says Microsoft keeps.
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { calendarSync } from "../../ipc/calendarSync";
import { mockCommands, mockInvoke, resetMock } from "../../ipc/mock";
import { MICROSOFT_REMOVED } from "../../ipc/mock/calendarSync";
import { useVault } from "../../state/vault";
import CalendarAccounts from "./CalendarAccounts";
import { choiceOf, tenantOf } from "./words";

/** Obviously not a real registration. */
const CLIENT_ID = "00000000-0000-4000-8000-00000000c1d0";
const READ_ONLY_NOTE =
  /Outlook calendars start read-only in Mosaic\. Mosaic's Outlook support has not yet been checked/;
const hook = (op: string, args: Record<string, unknown> = {}) => mockInvoke("mock_calendar_sync", { op, ...args });
const show = async () => {
  render(<CalendarAccounts />);
  await screen.findByRole("button", { name: "Add account…" });
  await waitFor(() => expect(screen.queryByText("Loading calendar accounts…")).toBeNull());
};
const account = (name: string) => screen.getByRole("article", { name });
async function connectOutlook(name = "Work") {
  await calendarSync.saveMicrosoftClient({ clientId: CLIENT_ID, tenant: "organizations" });
  return calendarSync.signInMicrosoft({ name, timezone: "UTC" });
}

beforeEach(async () => {
  resetMock();
  useVault.setState({ vault: await mockCommands.openVault("/mock/vault") });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  useVault.setState({ vault: null });
});

describe("the tenant choice", () => {
  test("is one of Microsoft's three names, or one organisation's tenant", () => {
    expect(tenantOf("common", "ignored")).toBe("common");
    expect(tenantOf("one", " contoso.example ")).toBe("contoso.example");
    expect(choiceOf(null)).toEqual({ choice: "common", tenantId: "" });
    expect(choiceOf("consumers")).toEqual({ choice: "consumers", tenantId: "" });
    expect(choiceOf("contoso.example")).toEqual({ choice: "one", tenantId: "contoso.example" });
  });
});

describe("adding an Outlook account", () => {
  test("registration, a wait that is cancelled, admin approval, then connected with calendars read-only", async () => {
    const user = userEvent.setup();
    await show();
    await user.click(screen.getByRole("button", { name: "Add account…" }));
    await user.click(await screen.findByRole("button", { name: /Outlook \/ Microsoft 365/ }));
    const form = await screen.findByRole("dialog", { name: "Sign in with Microsoft" });
    // The Entra steps, hedged; no address field and no secret field.
    expect(await within(form).findByText(/Mobile and desktop applications/)).toBeTruthy();
    expect(within(form).getByText(/Make no client secret/)).toBeTruthy();
    expect(within(form).getByText(/written without access to Microsoft Entra/)).toBeTruthy();
    expect(form.querySelector('input[type="password"], input[type="email"]')).toBeNull();
    const signIn = within(form).getByRole("button", { name: "Sign in with Microsoft" }) as HTMLButtonElement;
    expect(signIn.disabled).toBe(true);

    // One organisation needs its tenant; a client id that isn't one is refused by the host.
    await user.type(within(form).getByLabelText("Application (client) ID"), "not-a-client-id");
    await user.click(within(form).getByLabelText("One organisation"));
    expect(signIn.disabled).toBe(true);
    await user.type(within(form).getByLabelText("Directory (tenant) ID"), "contoso.example");
    await user.click(signIn);
    expect((await within(form).findByRole("alert")).textContent).toMatch(/Application \(client\) ID.*Microsoft Entra/);
    expect((await calendarSync.overview()).microsoft_client.ready).toBe(false);

    const id = within(form).getByLabelText("Application (client) ID") as HTMLInputElement;
    await user.clear(id);
    await user.type(id, CLIENT_ID);
    await hook("hold_sign_in");
    await user.click(signIn);
    const waiting = await screen.findByRole("dialog", { name: "Waiting for your browser" });
    // The focus is on the one button there, not lost with the one that was pressed.
    expect(document.activeElement).toBe(within(waiting).getByRole("button", { name: "Cancel sign-in" }));
    const status = within(waiting).getByRole("status").textContent;
    expect(status).toMatch(/as soon as Microsoft sends you back/);
    expect(status).toMatch(
      /If Microsoft says “Need admin approval”, your organisation's administrator has to approve the app first; Mosaic can't get past that page\. Cancel ends the wait\./,
    );
    expect((await calendarSync.overview()).microsoft_client).toEqual({
      client_id: CLIENT_ID,
      tenant: "contoso.example",
      ready: true,
    });
    await user.keyboard("{Escape}");
    expect(screen.getByRole("dialog", { name: "Waiting for your browser" })).toBeTruthy();
    await user.click(within(waiting).getByRole("button", { name: "Cancel sign-in" }));
    const again = await screen.findByRole("dialog", { name: "Sign in with Microsoft" });
    expect((await within(again).findByRole("alert")).textContent).toBe("The sign-in was cancelled.");
    // What was typed is still there, and the registration is not sent again.
    expect((within(again).getByLabelText("Application (client) ID") as HTMLInputElement).value).toBe(CLIENT_ID);
    await hook("hold_sign_in", { value: false });

    // An organisation whose administrator hasn't approved the app: Microsoft's number is shown.
    await hook("admin_approval");
    await user.click(within(again).getByRole("button", { name: "Sign in with Microsoft" }));
    expect(
      (await within(await screen.findByRole("dialog", { name: "Sign in with Microsoft" })).findByRole("alert"))
        .textContent,
    ).toMatch(/administrator has to approve this app before you can sign in \(AADSTS65001\)/);
    expect((await calendarSync.overview()).accounts).toEqual([]);
    await hook("admin_approval", { value: false });

    await user.click(screen.getByRole("button", { name: "Sign in with Microsoft" }));
    const choose = await screen.findByRole("dialog", { name: "Choose calendars to sync" });
    expect(within(choose).getByText(READ_ONLY_NOTE)).toBeTruthy();
    await user.click(within(choose).getByRole("checkbox", { name: "Calendar" }));
    await user.click(within(choose).getByRole("button", { name: "Sync 1 calendar" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    const [outlook] = (await calendarSync.overview()).accounts;
    expect(outlook).toMatchObject({ kind: "microsoft", user: "ada@contoso.example" });
    expect(outlook.calendars.find((item) => item.name === "Calendar")).toMatchObject({
      enabled: true,
      user_read_only: true,
    });
    const card = account("Outlook");
    expect(within(card).getByText(/Outlook \/ Microsoft 365 · ada@contoso\.example/)).toBeTruthy();
    expect((within(card).getByLabelText(/Read-only in Mosaic/) as HTMLInputElement).checked).toBe(true);
    expect(within(card).getByText(READ_ONLY_NOTE)).toBeTruthy();

    // The registration is listed by its id and tenant, and can't be forgotten while an account uses it.
    const registration = screen.getByRole("region", { name: "Microsoft app registration" });
    expect(within(registration).getByText(CLIENT_ID)).toBeTruthy();
    expect(within(registration).getByText("contoso.example")).toBeTruthy();
    await user.click(within(registration).getByRole("button", { name: "Forget this registration" }));
    expect((await screen.findByRole("alert")).textContent).toMatch(/remove that account first/);
  });

  test("a registration Settings already has fills the form, and a sign-in doesn't save it again", async () => {
    const user = userEvent.setup();
    await calendarSync.saveMicrosoftClient({ clientId: CLIENT_ID, tenant: "Consumers" });
    const save = vi.spyOn(calendarSync, "saveMicrosoftClient");
    await show();
    await user.click(screen.getByRole("button", { name: "Add account…" }));
    await user.click(await screen.findByRole("button", { name: /Outlook \/ Microsoft 365/ }));
    const form = await screen.findByRole("dialog", { name: "Sign in with Microsoft" });
    expect(((await within(form).findByLabelText("Application (client) ID")) as HTMLInputElement).value).toBe(CLIENT_ID);
    expect((within(form).getByLabelText("Personal accounts (consumers)") as HTMLInputElement).checked).toBe(true);
    expect(within(form).queryByLabelText("Directory (tenant) ID")).toBeNull();
    await user.click(within(form).getByRole("button", { name: "Sign in with Microsoft" }));
    await screen.findByRole("dialog", { name: "Choose calendars to sync" });
    expect(save).not.toHaveBeenCalled();
  });
});

describe("an Outlook account's card", () => {
  test("a calendar switched on starts read-only in Mosaic, says why, and can be made writable", async () => {
    const user = userEvent.setup();
    await connectOutlook();
    await show();
    const card = account("Work");
    await user.click(within(card).getByRole("switch", { name: "Sync Calendar" }));
    const ask = await screen.findByRole("dialog", { name: "Sync “Calendar”?" });
    expect(within(ask).getByText(READ_ONLY_NOTE)).toBeTruthy();
    await user.click(within(ask).getByRole("button", { name: "Switch on and sync" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    const readOnly = (await within(account("Work")).findByLabelText(/Read-only in Mosaic/)) as HTMLInputElement;
    expect(readOnly.checked).toBe(true);
    expect(within(account("Work")).getByText(READ_ONLY_NOTE)).toBeTruthy();
    // The person can turn it off once the checks have passed.
    await user.click(readOnly);
    await waitFor(async () =>
      expect((await calendarSync.overview()).accounts[0].calendars[0].user_read_only).toBe(false),
    );

    // Switched off and on again: read-only again.
    await user.click(within(account("Work")).getByRole("switch", { name: "Sync Calendar" }));
    await waitFor(async () => expect((await calendarSync.overview()).accounts[0].calendars[0].enabled).toBe(false));
    await user.click(within(account("Work")).getByRole("switch", { name: "Sync Calendar" }));
    await waitFor(async () =>
      expect((await calendarSync.overview()).accounts[0].calendars[0]).toMatchObject({
        enabled: true,
        user_read_only: true,
      }),
    );
  });

  test("signing in again waits for Microsoft's page and names admin approval", async () => {
    const user = userEvent.setup();
    const outlook = await connectOutlook();
    await hook("account", { id: outlook.id, set: { status: "needs_credentials" } });
    await show();
    await hook("hold_sign_in");
    await user.click(within(account("Work")).getByRole("button", { name: "Reconnect" }));
    const waiting = await screen.findByRole("dialog", { name: "Waiting for your browser" });
    expect(
      within(waiting).getByText("Sign in to ada@contoso.example on Microsoft's page, then come back here."),
    ).toBeTruthy();
    expect(within(waiting).getByRole("status").textContent).toMatch(/Need admin approval/);
    await hook("finish_sign_in");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(within(account("Work")).queryByRole("button", { name: "Reconnect" })).toBeNull();
  });

  test("removing it says that Microsoft keeps the access, and where to end it", async () => {
    const user = userEvent.setup();
    await connectOutlook();
    await show();
    await user.click(within(account("Work")).getByRole("button", { name: "More" }));
    await user.click(await screen.findByRole("menuitem", { name: "Remove account…" }));
    const dialog = await screen.findByRole("dialog", { name: "Remove Work?" });
    expect(within(dialog).getByText(/Microsoft has no way for an app to end its own access/)).toBeTruthy();
    expect(within(dialog).queryByText(/asks its service to end/)).toBeNull();
    await user.click(within(dialog).getByRole("button", { name: "Remove account" }));
    expect(await screen.findByText(MICROSOFT_REMOVED)).toBeTruthy();
    // With no account left, the registration can be forgotten.
    await user.click(screen.getByRole("button", { name: "Forget this registration" }));
    await waitFor(() => expect(screen.queryByRole("region", { name: "Microsoft app registration" })).toBeNull());
  });
});
