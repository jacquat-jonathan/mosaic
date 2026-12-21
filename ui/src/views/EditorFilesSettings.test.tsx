// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { api } from "../ipc/api";
import { useSettings } from "../state/settings";
import { useUi } from "../state/ui";
import { DEFAULT_VAULT_PREFS, useVaultPreferences } from "../state/vaultPreferences";
import { useSpellcheckLanguages } from "../spellcheckLanguage";
import { EditorFilesSettings } from "./EditorFilesSettings";

const policy = () => screen.getByRole("switch", { name: "Allow scripts in HTML previews" });
const reset = () => screen.getByRole("button", { name: "Reset Allow scripts in HTML previews" });

beforeEach(() => useVaultPreferences.setState({ root: "/vault", value: DEFAULT_VAULT_PREFS, error: null }));
afterEach(() => {
  cleanup();
  useSettings.getState().reset();
  useSpellcheckLanguages.setState({ languages: null, notice: null });
  vi.restoreAllMocks();
  useVaultPreferences.setState({ root: null, value: DEFAULT_VAULT_PREFS, error: null });
});

test("HTML policy disables both actions until the vault write completes", async () => {
  const user = userEvent.setup();
  let finish!: () => void;
  const pending = new Promise<null>((resolve) => {
    finish = () => resolve(null);
  });
  const save = vi.spyOn(api, "setVaultPreferences").mockReturnValue(pending);
  vi.spyOn(api, "vaultPreferences").mockResolvedValue({ ...DEFAULT_VAULT_PREFS, allow_html_scripts: true });
  render(<EditorFilesSettings />);
  await user.click(policy());
  expect(save).toHaveBeenCalledWith({ allow_html_scripts: true }, expect.any(String));
  expect(policy()).toHaveProperty("disabled", true);
  expect(reset()).toHaveProperty("disabled", true);
  expect(screen.getByRole("status").textContent).toBe("Saving HTML preview policy…");
  await user.click(reset());
  expect(save).toHaveBeenCalledTimes(1);
  await act(async () => finish());
  await waitFor(() => expect(policy().getAttribute("aria-checked")).toBe("true"));
  expect(policy()).toHaveProperty("disabled", false);
  expect(reset()).toHaveProperty("disabled", false);
});

test("a failed policy save keeps its value and exposes an associated retryable error", async () => {
  const user = userEvent.setup();
  vi.spyOn(api, "setVaultPreferences").mockRejectedValue(new Error("Write failed"));
  render(<EditorFilesSettings />);
  await user.click(policy());
  expect(await screen.findByRole("alert")).toHaveProperty("textContent", "Write failed");
  expect(policy().getAttribute("aria-checked")).toBe("false");
  expect(policy()).toHaveProperty("disabled", false);
  const descriptions = policy().getAttribute("aria-describedby")!.split(" ");
  expect(descriptions.some((id) => document.getElementById(id)?.textContent === "Write failed")).toBe(true);
});

test("missing or unreadable vault preferences disable policy edits", async () => {
  useVaultPreferences.setState({ root: null });
  render(<EditorFilesSettings />);
  expect(policy()).toHaveProperty("disabled", true);
  expect(reset()).toHaveProperty("disabled", true);
  expect(screen.getByRole("switch", { name: "Spellcheck" })).toHaveProperty("disabled", false);
  act(() => useVaultPreferences.setState({ root: "/vault", error: "Cannot read vault preferences" }));
  expect(screen.getByRole("alert").textContent).toBe("Cannot read vault preferences");
  expect(policy()).toHaveProperty("disabled", true);
  expect(reset()).toHaveProperty("disabled", true);
});

test("internet defaults save and reset independently of scripts", async () => {
  const user = userEvent.setup();
  const save = vi.spyOn(api, "setVaultPreferences").mockResolvedValue(null);
  vi.spyOn(api, "vaultPreferences").mockResolvedValue({ ...DEFAULT_VAULT_PREFS, allow_html_internet: true });
  render(<EditorFilesSettings />);
  const internet = screen.getByRole("switch", { name: "Allow internet in HTML previews" });
  await user.click(internet);
  expect(save).toHaveBeenCalledWith({ allow_html_internet: true }, expect.any(String));
  await waitFor(() => expect(internet.getAttribute("aria-checked")).toBe("true"));
  expect(policy().getAttribute("aria-checked")).toBe("false");
  await user.click(screen.getByRole("button", { name: "Reset Allow internet in HTML previews" }));
  expect(save).toHaveBeenLastCalledWith({ allow_html_internet: false }, expect.any(String));
});

const language = () => screen.getByRole("combobox", { name: "Spelling language" }) as HTMLSelectElement;
const optionNames = () => Array.from(language().options, (o) => o.textContent);
const GONE = "This Mac's spell checker no longer offers German";

test("the spellcheck language lists what the Mac offers, Automatic first, by name", async () => {
  const user = userEvent.setup();
  useSpellcheckLanguages.setState({ languages: ["fr_CH", "en", "pt_BR"] });
  render(<EditorFilesSettings />);
  expect(optionNames()).toEqual(["Automatic", "French (Switzerland)", "English", "Portuguese (Brazil)"]);
  expect(language().value).toBe("");
  await user.selectOptions(language(), "pt_BR");
  expect(useSettings.getState().spellcheckLanguage).toBe("pt_BR");
  expect(language().value).toBe("pt_BR");
  await user.click(screen.getByRole("button", { name: "Reset spellcheck language" }));
  expect(useSettings.getState().spellcheckLanguage).toBe("");
});

test("without a list only Automatic is offered", () => {
  useSettings.getState().set("spellcheckLanguage", "fr");
  render(<EditorFilesSettings />);
  expect(optionNames()).toEqual(["Automatic"]);
  expect(language().value).toBe("");
  act(() => useSpellcheckLanguages.setState({ languages: [] }));
  expect(optionNames()).toEqual(["Automatic"]);
});

test("the language is disabled while spellcheck is off", async () => {
  const user = userEvent.setup();
  useSpellcheckLanguages.setState({ languages: ["en"] });
  render(<EditorFilesSettings />);
  expect(language()).toHaveProperty("disabled", false);
  await user.click(screen.getByRole("switch", { name: "Spellcheck" }));
  expect(language()).toHaveProperty("disabled", true);
  expect(screen.getByRole("button", { name: "Reset spellcheck language" })).toHaveProperty("disabled", true);
});

test("a fallback notice is tied to the select and goes once another language is chosen", async () => {
  const user = userEvent.setup();
  useSpellcheckLanguages.setState({ languages: ["en", "fr"], notice: GONE });
  render(<EditorFilesSettings />);
  expect(screen.getByRole("status").textContent).toBe(GONE);
  const descriptions = language().getAttribute("aria-describedby")!.split(" ");
  expect(descriptions.map((id) => document.getElementById(id)?.textContent)).toContain(GONE);
  await user.selectOptions(language(), "fr");
  expect(screen.queryByRole("status")).toBeNull();
});

test("Reset Editor also returns the language to Automatic", async () => {
  const user = userEvent.setup();
  vi.spyOn(useUi.getState(), "ask").mockResolvedValue(true);
  useSettings.getState().set("spellcheckLanguage", "en");
  useSpellcheckLanguages.setState({ languages: ["en"] });
  render(<EditorFilesSettings />);
  await user.click(screen.getByRole("button", { name: "Reset Editor…" }));
  await waitFor(() => expect(useSettings.getState().spellcheckLanguage).toBe(""));
});
