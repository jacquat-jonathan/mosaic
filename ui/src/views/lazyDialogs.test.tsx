// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, test } from "vitest";
import { useFeedback } from "../feedback/store";
import { closeTour, showTour } from "../state/tour";
import { useUi } from "../state/ui";
import { FeatureTour, FeedbackHost, HistoryModal, ReleaseHistory, UpdatePrompt } from "./lazyDialogs";

afterEach(() => {
  cleanup();
  closeTour();
  useFeedback.getState().hide();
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
