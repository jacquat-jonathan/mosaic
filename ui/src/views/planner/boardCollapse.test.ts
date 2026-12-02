// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from "vitest";
import { loadCollapsedLanes, saveCollapsedLanes } from "./boardCollapse";

beforeEach(() => localStorage.clear());

describe("board collapse memory", () => {
  it("round-trips per vault and forgets an empty set", () => {
    saveCollapsedLanes("/a", new Set(["e1", "__unassigned"]));
    expect([...loadCollapsedLanes("/a")].sort()).toEqual(["__unassigned", "e1"]);
    expect(loadCollapsedLanes("/b").size).toBe(0);
    saveCollapsedLanes("/a", new Set());
    expect(localStorage.getItem("mosaic:board-collapsed:/a")).toBeNull();
  });

  it("ignores invalid storage and a missing vault", () => {
    localStorage.setItem("mosaic:board-collapsed:/a", "{oops");
    expect(loadCollapsedLanes("/a").size).toBe(0);
    localStorage.setItem("mosaic:board-collapsed:/a", JSON.stringify(["e1", 3, null]));
    expect([...loadCollapsedLanes("/a")]).toEqual(["e1"]);
    saveCollapsedLanes("", new Set(["e1"]));
    expect(localStorage.length).toBe(1);
    expect(loadCollapsedLanes("").size).toBe(0);
  });
});
