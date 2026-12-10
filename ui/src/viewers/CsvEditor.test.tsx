// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { useWorkspace, type Buffer } from "../state/workspace";
import { CsvEditor } from "./CsvEditor";

const original = useWorkspace.getState().edit;
afterEach(() => {
  cleanup();
  useWorkspace.setState({ edit: original });
});

function buffer(content: string, path = "data.csv"): Buffer {
  return {
    path,
    kind: "csv",
    content,
    baseHash: "h",
    dirty: false,
    conflict: null,
    deleted: false,
    error: null,
    version: 0,
  } as Buffer;
}

test("an empty CSV starts a header from + Row or + Column", () => {
  const edit = vi.fn();
  useWorkspace.setState({ edit });
  render(<CsvEditor buffer={buffer("")} />);
  fireEvent.click(screen.getByRole("button", { name: "Row" }));
  expect(edit).toHaveBeenLastCalledWith("data.csv", "column 1\n\n");
  fireEvent.click(screen.getByRole("button", { name: "Column" }));
  expect(edit).toHaveBeenLastCalledWith("data.csv", "column 1\n");
});
