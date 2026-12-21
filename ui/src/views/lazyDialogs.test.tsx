// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, expect, test, vi } from "vitest";
import { useFeedback } from "../feedback/store";
import { msg } from "../i18n";
import { closeTour, showTour } from "../state/tour";
import { useUi } from "../state/ui";
import { useUpdateFlow } from "../state/updates";
import { LazyDialog, lazyDialog } from "./lazyDialog";
import { FeatureTour, FeedbackHost, HistoryModal, ReleaseHistory, UpdatePrompt } from "./lazyDialogs";

afterEach(() => {
  cleanup();
  closeTour();
  useFeedback.getState().hide();
  useUpdateFlow.setState({ prompt: false });
});

test("the stand-ins render nothing, and load no dialog, until their dialog opens", () => {
  const { container } = render(
    <>
      <FeatureTour />
      <ReleaseHistory />
      <UpdatePrompt />
      <HistoryModal />
      <FeedbackHost version="1.0.0" />
    </>,
  );
  expect(container.innerHTML).toBe("");
  expect(useUi.getState().history).toBeNull();
});

test("an opened dialog loads on demand and shows", async () => {
  render(<FeatureTour />);
  act(() => showTour());
  expect(await screen.findByRole("dialog", { name: "Welcome to Mosaic" })).toBeTruthy();
});

test("the feedback dialog loads on demand", async () => {
  render(<FeedbackHost version="1.0.0" />);
  act(() => useFeedback.getState().show());
  expect(await screen.findByRole("dialog")).toBeTruthy();
});

test("the update prompt loads when a release is offered", async () => {
  render(<UpdatePrompt />);
  act(() => useUpdateFlow.setState({ prompt: true }));
  expect(await screen.findByRole("dialog")).toBeTruthy();
});

let attempts = 0;
const broken = lazyDialog<object>(
  () => {
    attempts += 1;
    return attempts === 1 ? Promise.reject(new Error("chunk missing")) : Promise.resolve(() => <p>Loaded dialog</p>);
  },
  "test dialog",
  msg("The feature tour couldn't be loaded. Try again."),
  () => setBrokenOpen(false),
);
let setBrokenOpen: (value: boolean) => void = () => {};
function BrokenHost() {
  const [shown, setShown] = useState(false);
  setBrokenOpen = setShown;
  return (
    <>
      <button type="button">Still here</button>
      {shown ? <LazyDialog spec={broken} props={{}} /> : null}
    </>
  );
}

test("a dialog whose code can't be loaded closes, says so, leaves the window standing, and loads on the next open", async () => {
  const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
  useUi.setState({ message: null });
  render(<BrokenHost />);
  act(() => setBrokenOpen(true));
  await waitFor(() =>
    expect(useUi.getState().message).toEqual({
      text: "The feature tour couldn't be loaded. Try again.",
      tone: "error",
    }),
  );
  expect(screen.getByRole("button", { name: "Still here" })).toBeTruthy();
  expect(screen.queryByText("Loaded dialog")).toBeNull();
  act(() => setBrokenOpen(true));
  expect(await screen.findByText("Loaded dialog")).toBeTruthy();
  expect(attempts).toBe(2);
  quiet.mockRestore();
});

test("a lazily loaded dialog takes focus when it shows and gives it back when it closes", async () => {
  render(
    <>
      <button type="button" onClick={(event) => useFeedback.getState().show(event.currentTarget)}>
        Send feedback
      </button>
      <FeedbackHost version="1.0.0" />
    </>,
  );
  const opener = screen.getByRole("button", { name: "Send feedback" });
  opener.focus();
  act(() => opener.click());
  const dialog = await screen.findByRole("dialog");
  await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));
  act(() => useFeedback.getState().hide());
  await waitFor(() => expect(document.activeElement).toBe(opener));
});

test("asking again while the dialog loads still shows one dialog", async () => {
  render(<FeatureTour />);
  act(() => showTour());
  act(() => showTour());
  await screen.findByRole("dialog", { name: "Welcome to Mosaic" });
  act(() => showTour());
  expect(screen.getAllByRole("dialog")).toHaveLength(1);
});
