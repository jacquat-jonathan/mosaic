import { expect, test } from "vitest";
import { align } from "./align";

const other = { x: 100, y: 100, width: 200, height: 100 };

test("snaps left edges and centres within the threshold", () => {
  expect(align({ x: 104, y: 400, width: 200, height: 50 }, [other])).toEqual({
    x: 100,
    y: 400,
    guideX: 100,
    guideY: undefined,
  });
  // Centre 198 → 200 (the other card's centre).
  expect(align({ x: 148, y: 400, width: 100, height: 50 }, [other])).toMatchObject({ x: 150, guideX: 200 });
});

test("snaps vertically too, independently", () => {
  expect(align({ x: 600, y: 197, width: 80, height: 40 }, [other])).toMatchObject({ x: 600, y: 200, guideY: 200 });
});

test("leaves the card alone when nothing is close", () => {
  expect(align({ x: 500, y: 500, width: 80, height: 40 }, [other])).toEqual({
    x: 500,
    y: 500,
    guideX: undefined,
    guideY: undefined,
  });
});

test("picks the closest line", () => {
  const near = { x: 0, y: 0, width: 10, height: 10 };
  expect(align({ x: 103, y: 600, width: 10, height: 10 }, [other, { ...near, x: 101 }])).toMatchObject({
    x: 101,
    guideX: 101,
  });
});

test("aligning lines up edges or centres with the selection's bounds and leaves boxes in place out", async () => {
  const { alignBoxes } = await import("./align");
  const boxes = [
    { id: "a", x: 0, y: 0, width: 100, height: 50 },
    { id: "b", x: 40, y: 200, width: 200, height: 80 },
  ];
  expect(alignBoxes(boxes, "left")).toEqual(new Map([["b", { x: 0, y: 200 }]]));
  expect(alignBoxes(boxes, "right")).toEqual(new Map([["a", { x: 140, y: 0 }]]));
  expect(alignBoxes(boxes, "center")).toEqual(
    new Map([
      ["a", { x: 70, y: 0 }],
      ["b", { x: 20, y: 200 }],
    ]),
  );
  expect(alignBoxes(boxes, "top")).toEqual(new Map([["b", { x: 40, y: 0 }]]));
  expect(alignBoxes(boxes, "bottom")).toEqual(new Map([["a", { x: 0, y: 230 }]]));
  expect(alignBoxes(boxes, "middle").get("a")).toEqual({ x: 0, y: 115 });
  expect(alignBoxes([boxes[0]], "left").size).toBe(0);
});

test("distributing keeps the outer boxes and spaces the others equally", async () => {
  const { distributeBoxes } = await import("./align");
  const boxes = [
    { id: "c", x: 500, y: 0, width: 100, height: 40 },
    { id: "a", x: 0, y: 0, width: 100, height: 40 },
    { id: "b", x: 120, y: 30, width: 60, height: 40 },
    { id: "d", x: 130, y: 0, width: 40, height: 40 },
  ];
  // Span 0–600, sizes 300: three gaps of 100. Order by centre: a, d (150), b (150, then by id… b < d), c.
  const moved = distributeBoxes(boxes, "horizontal");
  expect(moved.get("b")).toEqual({ x: 200, y: 30 });
  expect(moved.get("d")).toEqual({ x: 360, y: 0 });
  expect(moved.has("a") || moved.has("c")).toBe(false);
  expect(distributeBoxes(boxes.slice(0, 2), "vertical").size).toBe(0);
  const column = [
    { id: "a", x: 0, y: 0, width: 10, height: 10 },
    { id: "b", x: 0, y: 15, width: 10, height: 10 },
    { id: "c", x: 0, y: 100, width: 10, height: 10 },
  ];
  expect(distributeBoxes(column, "vertical")).toEqual(new Map([["b", { x: 0, y: 50 }]]));
});

test("matching size copies the reference's width and/or height and leaves unchanged boxes out", async () => {
  const { matchSize } = await import("./align");
  const boxes = [
    { id: "ref", x: 0, y: 0, width: 200, height: 100 },
    { id: "a", x: 300, y: 0, width: 120, height: 100 },
    { id: "b", x: 0, y: 300, width: 200, height: 60 },
    { id: "same", x: 600, y: 600, width: 200, height: 100 },
  ];
  expect(matchSize(boxes, "ref", "width")).toEqual([{ id: "a", width: 200, height: 100 }]);
  expect(matchSize(boxes, "ref", "height")).toEqual([{ id: "b", width: 200, height: 100 }]);
  expect(matchSize(boxes, "ref", "both")).toEqual([
    { id: "a", width: 200, height: 100 },
    { id: "b", width: 200, height: 100 },
  ]);
  expect(matchSize(boxes, "a", "height")).toEqual([{ id: "b", width: 200, height: 100 }]);
  expect(matchSize(boxes, "missing", "both")).toEqual([]);
});
