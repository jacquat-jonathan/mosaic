// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { App } from "./App";
import { api } from "./ipc/api";
import { useVault } from "./state/vault";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  useVault.setState({ vault: null, error: null });
});

test("a last vault that can't be reopened at launch shows why on the Welcome screen", async () => {
  vi.spyOn(api, "currentVault").mockResolvedValue(null);
  vi.spyOn(api, "lastVault").mockResolvedValue("/Users/me/Notes");
  vi.spyOn(api, "openVault").mockRejectedValue({ code: "denied", message: "Mosaic can't read /Users/me/Notes" });
  render(<App />);
  expect(await screen.findByText("Mosaic can't read /Users/me/Notes")).toBeTruthy();
  expect(screen.getByRole("main", { name: "Welcome" })).toBeTruthy();
});
