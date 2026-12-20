// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { api } from "../ipc/api";
import type { BackupCreated } from "../ipc/types";
import { BackupSettings, MIN_PASSPHRASE_CHARS } from "./BackupSettings";
import { DesignSystemScope } from "./DesignSystemScope";

const PASSPHRASE = "correct horse battery staple";
const made = (path: string, encrypted: boolean): BackupCreated => ({
  path,
  encrypted,
  files: 3,
  private_state: false,
  warnings: [],
});

/** The host's save dialog, answered with the suggested name in /Backups; the token is the place,
 *  so a test can read off the create call where the bundle went. */
function dialogAnswers() {
  return vi.spyOn(api, "chooseBackupDestination").mockImplementation(async (name) => {
    const path = `/Backups/${name}`;
    return { token: path, path };
  });
}

beforeEach(() => {
  dialogAnswers();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

async function openDialog() {
  const user = userEvent.setup();
  render(
    <DesignSystemScope>
      <BackupSettings vaultName="Vault" />
    </DesignSystemScope>,
  );
  await user.click(screen.getByRole("button", { name: "Back up…" }));
  const dialog = await screen.findByRole("dialog", { name: "Back up this vault" });
  return { user, dialog };
}
const field = (name: string) => screen.getByLabelText(name) as HTMLInputElement;
const save = () => screen.getByRole("button", { name: "Choose where to save…" });

/** The dialog's own live region. Its notices are status regions too, so it is told apart by what it is. */
function progress(): HTMLElement {
  const regions = screen.getAllByRole("status").filter((region) => region.classList.contains("backup-progress"));
  expect(regions).toHaveLength(1);
  return regions[0];
}

test("a plain backup asks for no passphrase and sends none", async () => {
  const create = vi.spyOn(api, "createBackup").mockImplementation(async (path) => made(path, false));
  const { user } = await openDialog();
  expect(screen.queryByLabelText("Passphrase")).toBeNull();
  expect(screen.queryByText(/no way to recover/)).toBeNull();
  await user.click(screen.getByRole("switch", { name: "Include private state" }));
  await user.click(save());
  await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
  const [destination, includePrivate, passphrase] = create.mock.calls[0];
  expect(destination).toMatch(/^\/Backups\/Vault backup \d{4}-\d\d-\d\d \d{4}$/);
  expect(includePrivate).toBe(true);
  expect(passphrase).toBeNull();
  expect(await screen.findByText("Backup saved.")).toBeTruthy();
  expect(screen.getByText(/not encrypted/)).toBeTruthy();
  expect(screen.queryByRole("dialog")).toBeNull();
});

test("encrypting warns that a lost passphrase can't be recovered, and hides what is typed", async () => {
  const { user } = await openDialog();
  await user.click(screen.getByRole("switch", { name: "Encrypt with a passphrase" }));
  expect(screen.getByText(/no way to recover this backup if you lose the passphrase/)).toBeTruthy();
  expect(screen.getByText(new RegExp(`At least ${MIN_PASSPHRASE_CHARS} characters`))).toBeTruthy();
  for (const name of ["Passphrase", "Repeat passphrase"]) {
    expect(field(name).type).toBe("password");
    // A new secret: no saved password is offered for it, and what is typed isn't remembered.
    expect(field(name).autocomplete).toBe("new-password");
    expect(field(name).getAttribute("spellcheck")).toBe("false");
  }
  const toggle = screen.getByRole("button", { name: "Show passphrase" });
  expect(toggle.getAttribute("aria-pressed")).toBe("false");
  await user.click(toggle);
  expect(field("Passphrase").type).toBe("text");
  expect(field("Repeat passphrase").type).toBe("text");
  await user.click(screen.getByRole("button", { name: "Hide passphrase" }));
  expect(field("Passphrase").type).toBe("password");
});

test("a passphrase that is too short or typed differently is refused before anything is saved", async () => {
  const create = vi.spyOn(api, "createBackup").mockImplementation(async (path) => made(path, true));
  const { user } = await openDialog();
  await user.click(screen.getByRole("switch", { name: "Encrypt with a passphrase" }));

  await user.type(field("Passphrase"), "elevenchars");
  await user.type(field("Repeat passphrase"), "elevenchars");
  await user.click(save());
  expect(await screen.findByText("Use at least 12 characters for the passphrase.")).toBeTruthy();
  expect(field("Passphrase").getAttribute("aria-invalid")).toBe("true");
  expect(document.activeElement).toBe(field("Passphrase"));

  // Long enough now, with no rule about what it is made of; the repeat no longer matches.
  await user.type(field("Passphrase"), "x");
  expect(screen.queryByText("Use at least 12 characters for the passphrase.")).toBeNull();
  await user.click(save());
  expect(await screen.findByText("The two passphrases differ.")).toBeTruthy();
  expect(field("Repeat passphrase").getAttribute("aria-invalid")).toBe("true");
  expect(create).not.toHaveBeenCalled();

  await user.type(field("Repeat passphrase"), "x");
  await user.click(save());
  await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
  expect(create.mock.calls[0][2]).toBe("elevencharsx");
});

test("the passphrase is handed over once and is gone from the page before the backup finishes", async () => {
  let finish!: (result: BackupCreated) => void;
  const create = vi.spyOn(api, "createBackup").mockImplementation(
    (path) =>
      new Promise<BackupCreated>((resolve) => {
        finish = () => resolve(made(path, true));
      }),
  );
  const { user } = await openDialog();
  await user.click(screen.getByRole("switch", { name: "Encrypt with a passphrase" }));
  await user.type(field("Passphrase"), PASSPHRASE);
  await user.type(field("Repeat passphrase"), PASSPHRASE);
  await user.click(screen.getByRole("button", { name: "Show passphrase" }));
  await user.click(save());

  await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
  const [destination, includePrivate, passphrase] = create.mock.calls[0];
  expect(destination).toMatch(/^\/Backups\/Vault backup .*\.mosaic-backup\.age$/);
  expect(includePrivate).toBe(false);
  expect(passphrase).toBe(PASSPHRASE);
  // Still backing up: the fields are already empty and hidden again, and nothing can be typed or sent.
  expect(field("Passphrase").value).toBe("");
  expect(field("Repeat passphrase").value).toBe("");
  expect(field("Passphrase").type).toBe("password");
  expect(document.body.innerHTML).not.toContain(PASSPHRASE);
  expect((screen.getByRole("button", { name: "Backing up…" }) as HTMLButtonElement).disabled).toBe(true);
  expect((screen.getByRole("button", { name: "Cancel" }) as HTMLButtonElement).disabled).toBe(true);
  // Said where a screen reader hears it, not only on the button.
  expect(progress().textContent).toBe("Encrypting and backing up… Keep this window open until it is done.");

  finish(made(destination, true));
  expect(await screen.findByText("Encrypted backup saved.")).toBeTruthy();
  expect(screen.getByText(/Keep the passphrase/)).toBeTruthy();
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(document.body.innerHTML).not.toContain(PASSPHRASE);
  expect(create).toHaveBeenCalledTimes(1);
});

test("a failed backup says why, without the passphrase, and asks for it again", async () => {
  vi.spyOn(api, "createBackup").mockRejectedValue({ code: "invalid", message: "backup destination already exists" });
  const { user } = await openDialog();
  await user.click(screen.getByRole("switch", { name: "Encrypt with a passphrase" }));
  await user.type(field("Passphrase"), PASSPHRASE);
  await user.type(field("Repeat passphrase"), PASSPHRASE);
  await user.click(save());
  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toMatch(/already exists/i);
  expect(screen.getByRole("dialog", { name: "Back up this vault" })).toBeTruthy();
  expect(field("Passphrase").value).toBe("");
  expect(field("Repeat passphrase").value).toBe("");
  expect(document.body.innerHTML).not.toContain(PASSPHRASE);
  // No error about the emptied fields until the person tries again.
  expect(screen.queryByText(/Use at least 12 characters for the passphrase/)).toBeNull();
  expect((save() as HTMLButtonElement).disabled).toBe(false);
});

test("the place comes from the host's save dialog: the page sends a name and passes on a token", async () => {
  const choose = vi
    .spyOn(api, "chooseBackupDestination")
    .mockResolvedValue({ token: "token-1", path: "/Volumes/Safe/Elsewhere.mosaic-backup.age" });
  const create = vi
    .spyOn(api, "createBackup")
    .mockImplementation(async () => made("/Volumes/Safe/Elsewhere.mosaic-backup.age", true));
  const { user } = await openDialog();
  await user.click(screen.getByRole("switch", { name: "Encrypt with a passphrase" }));
  await user.type(field("Passphrase"), PASSPHRASE);
  await user.type(field("Repeat passphrase"), PASSPHRASE);
  await user.click(save());
  await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
  expect(choose).toHaveBeenCalledTimes(1);
  const [name, encrypted] = choose.mock.calls[0];
  // A bare file name: no folder is suggested, and none is sent to the backup.
  expect(name).toMatch(/^Vault backup \d{4}-\d\d-\d\d \d{4}\.mosaic-backup\.age$/);
  expect(encrypted).toBe(true);
  expect(create.mock.calls[0].slice(0, 3)).toEqual(["token-1", false, PASSPHRASE]);
  expect(JSON.stringify(choose.mock.calls)).not.toContain(PASSPHRASE);
  expect(await screen.findByText("/Volumes/Safe/Elsewhere.mosaic-backup.age")).toBeTruthy();
});

test("what the dialog is waiting for is announced, from one live region that is there throughout", async () => {
  let answer!: (chosen: { token: string; path: string } | null) => void;
  vi.spyOn(api, "chooseBackupDestination").mockImplementation(() => new Promise((resolve) => (answer = resolve)));
  let finish!: () => void;
  vi.spyOn(api, "createBackup").mockImplementation(
    () => new Promise<BackupCreated>((resolve) => (finish = () => resolve(made("/Backups/Plain", false)))),
  );
  const { user, dialog } = await openDialog();
  const status = progress;
  // Present and silent before anything happens: a region that appears with its text is not
  // reliably announced.
  const region = status();
  expect(region.textContent).toBe("");
  expect(dialog.contains(region)).toBe(true);
  await user.click(save());
  await waitFor(() => expect(status().textContent).toBe("Choose where to save the backup."));
  expect(status()).toBe(region);
  answer({ token: "t", path: "/Backups/Plain" });
  await waitFor(() => expect(status().textContent).toBe("Backing up… Keep this window open until it is done."));
  expect(status()).toBe(region);
  finish();
  expect(await screen.findByText("Backup saved.")).toBeTruthy();
});

test("the live region falls silent when the save dialog is cancelled or the backup fails", async () => {
  const choose = vi.spyOn(api, "chooseBackupDestination").mockResolvedValueOnce(null);
  vi.spyOn(api, "createBackup").mockRejectedValue({ code: "invalid", message: "backup destination already exists" });
  const { user } = await openDialog();
  const status = progress;
  await user.click(save());
  await waitFor(() => expect(choose).toHaveBeenCalledTimes(1));
  await waitFor(() => expect((save() as HTMLButtonElement).disabled).toBe(false));
  expect(status().textContent).toBe("");
  await user.click(save());
  expect((await screen.findByRole("alert")).textContent).toMatch(/already exists/);
  expect(status().textContent).toBe("");
});

test("cancelling the save dialog makes no backup and keeps what was typed", async () => {
  const choose = vi.spyOn(api, "chooseBackupDestination").mockResolvedValue(null);
  const create = vi.spyOn(api, "createBackup");
  const { user } = await openDialog();
  await user.click(screen.getByRole("switch", { name: "Encrypt with a passphrase" }));
  await user.type(field("Passphrase"), PASSPHRASE);
  await user.type(field("Repeat passphrase"), PASSPHRASE);
  await user.click(save());
  await waitFor(() => expect(choose).toHaveBeenCalledTimes(1));
  await waitFor(() => expect((save() as HTMLButtonElement).disabled).toBe(false));
  expect(create).not.toHaveBeenCalled();
  expect(field("Passphrase").value).toBe(PASSPHRASE);
  expect(field("Repeat passphrase").value).toBe(PASSPHRASE);
  expect(screen.getByRole("dialog", { name: "Back up this vault" })).toBeTruthy();
});

test("cancelling, or turning encryption off, forgets what was typed", async () => {
  const create = vi.spyOn(api, "createBackup");
  const { user } = await openDialog();
  const encrypt = screen.getByRole("switch", { name: "Encrypt with a passphrase" });
  await user.click(encrypt);
  await user.type(field("Passphrase"), PASSPHRASE);
  await user.click(encrypt);
  await user.click(encrypt);
  expect(field("Passphrase").value).toBe("");

  await user.type(field("Passphrase"), PASSPHRASE);
  await user.click(screen.getByRole("button", { name: "Cancel" }));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(document.body.innerHTML).not.toContain(PASSPHRASE);
  await user.click(screen.getByRole("button", { name: "Back up…" }));
  await user.click(await screen.findByRole("switch", { name: "Encrypt with a passphrase" }));
  expect(field("Passphrase").value).toBe("");
  expect(create).not.toHaveBeenCalled();
});
