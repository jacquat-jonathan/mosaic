// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { ErrorBoundary } from "./ErrorBoundary";

let fail = true;
function Fragile() {
  if (fail) throw "plain string thrown";
  return <p>rendered</p>;
}

beforeEach(() => {
  fail = true;
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

test("shows the fallback with the error, logs it, and renders the children again on reset", () => {
  render(
    <ErrorBoundary
      logName="test view"
      fallback={(error, reset) => (
        <button type="button" onClick={reset}>
          {error.message}
        </button>
      )}
    >
      <Fragile />
    </ErrorBoundary>,
  );
  const retry = screen.getByRole("button", { name: "plain string thrown" });
  expect(console.error).toHaveBeenCalledWith(
    "Mosaic: test view failed to render",
    "plain string thrown",
    expect.anything(),
  );
  fail = false;
  fireEvent.click(retry);
  expect(screen.getByText("rendered")).toBeTruthy();
});

test("a new reset key clears the error", () => {
  const view = render(
    <ErrorBoundary resetKey="a" fallback={() => <p>failed</p>}>
      <Fragile />
    </ErrorBoundary>,
  );
  expect(screen.getByText("failed")).toBeTruthy();
  fail = false;
  view.rerender(
    <ErrorBoundary resetKey="b" fallback={() => <p>failed</p>}>
      <Fragile />
    </ErrorBoundary>,
  );
  expect(screen.getByText("rendered")).toBeTruthy();
});
