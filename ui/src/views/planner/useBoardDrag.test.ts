// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, test } from "vitest";
import { useBoardDrag } from "./useBoardDrag";

afterEach(cleanup);

test("starts with nothing dragged, and endDrag clears only the task drag", () => {
  const { result } = renderHook(() => useBoardDrag());
  expect(result.current).toMatchObject({
    draggedId: null,
    draggedEpicId: null,
    epicDropTarget: undefined,
    dropTarget: null,
  });
  act(() => {
    result.current.setDraggedId("task");
    result.current.setDropTarget("lane:new");
    result.current.setDraggedEpicId("epic");
    result.current.setEpicDropTarget(null);
  });
  expect(result.current).toMatchObject({
    draggedId: "task",
    dropTarget: "lane:new",
    draggedEpicId: "epic",
    epicDropTarget: null,
  });
  act(() => result.current.endDrag());
  expect(result.current).toMatchObject({
    draggedId: null,
    dropTarget: null,
    draggedEpicId: "epic",
    epicDropTarget: null,
  });
});
