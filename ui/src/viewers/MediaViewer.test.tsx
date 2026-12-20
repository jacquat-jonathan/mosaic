// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { useVault } from "../state/vault";
const mocks = vi.hoisted(() => ({ fileUrl: vi.fn(), openInDefaultApp: vi.fn(), revealInFinder: vi.fn() }));
vi.mock("../ipc/api", async (original) => ({
  ...(await original<typeof import("../ipc/api")>()),
  fileUrl: mocks.fileUrl,
  openInDefaultApp: mocks.openInDefaultApp,
  revealInFinder: mocks.revealInFinder,
}));
import { MediaViewer } from "./MediaViewer";

const URL = "mosaic-asset://localhost/cap/vault/Recordings/memo.m4a";

beforeEach(() => {
  useVault.setState({ vault: { root: "/vault", name: "Vault" } });
  // jsdom has no media engine: WebKit's answers are stood in for.
  vi.spyOn(HTMLMediaElement.prototype, "canPlayType").mockReturnValue("maybe");
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
  mocks.fileUrl.mockResolvedValue(URL);
  mocks.openInDefaultApp.mockResolvedValue(undefined);
  mocks.revealInFinder.mockResolvedValue(undefined);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

test("an audio file opens in a player with its name, loading only its details, and takes the focus", async () => {
  render(<MediaViewer path="Recordings/memo.m4a" kind="audio" />);
  expect(screen.getByRole("heading", { name: "memo.m4a" })).toBeTruthy();
  expect(screen.getByRole("status").textContent).toContain("Loading");
  const player = (await screen.findByLabelText("Audio: memo.m4a")) as HTMLAudioElement;
  expect(player.tagName).toBe("AUDIO");
  expect(player.getAttribute("src")).toBe(URL);
  expect(player.controls).toBe(true);
  expect(player.preload).toBe("metadata");
  expect(player.autoplay).toBe(false);
  // The focus moves in an effect, after the player is on screen: the element is found first.
  await waitFor(() => expect(document.activeElement).toBe(player));
  expect(mocks.fileUrl).toHaveBeenCalledWith("Recordings/memo.m4a");
});

test("a video the player can't decode says so and offers the Finder and the default app", async () => {
  mocks.fileUrl.mockResolvedValue("mosaic-asset://localhost/cap/vault/clip.webm");
  render(<MediaViewer path="clip.webm" kind="video" />);
  const player = await screen.findByLabelText("Video: clip.webm");
  expect(player.tagName).toBe("VIDEO");
  Object.defineProperty(player, "error", { value: { code: 4 } });
  fireEvent.error(player);
  expect(screen.getByRole("alert").textContent).toContain(
    "Mosaic can't play “clip.webm”. macOS can't play this format or codec.",
  );
  fireEvent.click(screen.getByRole("button", { name: "Open in default app" }));
  fireEvent.click(screen.getByRole("button", { name: "Show in Finder" }));
  expect(mocks.openInDefaultApp).toHaveBeenCalledWith("clip.webm");
  expect(mocks.revealInFinder).toHaveBeenCalledWith("clip.webm");
  // Trying again loads it afresh.
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  expect(await screen.findByLabelText("Video: clip.webm")).not.toBe(player);
});

test("a type WebKit can't play isn't fetched, and a refused action is shown", async () => {
  vi.mocked(HTMLMediaElement.prototype.canPlayType).mockReturnValue("");
  mocks.openInDefaultApp.mockRejectedValue({ code: "denied", message: "can't be opened" });
  render(<MediaViewer path="song.flac" kind="audio" />);
  expect(screen.getByRole("alert").textContent).toContain("macOS can't play this format.");
  expect(mocks.fileUrl).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Open in default app" }));
  expect(await screen.findByText("can't be opened")).toBeTruthy();
});

test("a file the asset protocol refuses shows why", async () => {
  mocks.fileUrl.mockRejectedValue(new Error("Asset is unavailable or uses a symbolic link"));
  render(<MediaViewer path="linked.mp3" kind="audio" />);
  expect((await screen.findByRole("alert")).textContent).toContain("Asset is unavailable or uses a symbolic link");
});

test("playback stops and the file is let go when the tab is closed or another tab is shown", async () => {
  const view = render(<MediaViewer path="Recordings/memo.m4a" kind="audio" />);
  const player = (await screen.findByLabelText("Audio: memo.m4a")) as HTMLAudioElement;
  view.unmount();
  expect(player.pause).toHaveBeenCalled();
  expect(player.hasAttribute("src")).toBe(false);
});

test("Space and the arrow keys stay with the player; ⌘ shortcuts still reach the app", async () => {
  const shortcut = vi.fn();
  window.addEventListener("keydown", shortcut);
  try {
    render(<MediaViewer path="Recordings/memo.m4a" kind="audio" />);
    const player = await screen.findByLabelText("Audio: memo.m4a");
    for (const key of [" ", "ArrowLeft", "ArrowRight"]) fireEvent.keyDown(player, { key });
    expect(shortcut).not.toHaveBeenCalled();
    fireEvent.keyDown(player, { key: "w", metaKey: true });
    expect(shortcut).toHaveBeenCalledTimes(1);
  } finally {
    window.removeEventListener("keydown", shortcut);
  }
});

test("a late URL from the previous vault is not played", async () => {
  let finish!: (value: string) => void;
  mocks.fileUrl.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
  render(<MediaViewer path="a.mp3" kind="audio" />);
  await act(async () => useVault.setState({ vault: { root: "/other", name: "Other" } }));
  await act(async () => finish("mosaic-asset://localhost/old/vault/a.mp3"));
  const player = await screen.findByLabelText("Audio: a.mp3");
  expect(player.getAttribute("src")).toBe(URL);
});
