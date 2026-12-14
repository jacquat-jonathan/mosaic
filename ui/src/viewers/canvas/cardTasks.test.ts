import { expect, test } from "vitest";
import { cardTaskFields, readingOrder } from "./cardTasks";

test("the first non-empty line is the title and the rest the description", () => {
  expect(cardTaskFields("\n  \nBuy milk\n\nFull fat\nTwo litres\n\n")).toEqual({
    title: "Buy milk",
    description: "Full fat\nTwo litres",
  });
  expect(cardTaskFields("Only a title")).toEqual({ title: "Only a title", description: "" });
  expect(cardTaskFields("Title\r\nBody")).toEqual({ title: "Title", description: "Body" });
});

test("blank text makes no task", () => {
  expect(cardTaskFields("")).toBeNull();
  expect(cardTaskFields("  \n\t\n")).toBeNull();
});

test("Markdown around the title is removed", () => {
  const title = (text: string) => cardTaskFields(text)?.title;
  expect(title("## Heading")).toBe("Heading");
  expect(title("- item")).toBe("item");
  expect(title("* item")).toBe("item");
  expect(title("+ item")).toBe("item");
  expect(title("12. item")).toBe("item");
  expect(title("- [ ] open task")).toBe("open task");
  expect(title("- [x] done task")).toBe("done task");
  expect(title("[X] done task")).toBe("done task");
  expect(title("**bold**")).toBe("bold");
  expect(title("__bold__")).toBe("bold");
  expect(title("*em*")).toBe("em");
  expect(title("_em_")).toBe("em");
  expect(title("`code`")).toBe("code");
  expect(title("# **_both_**")).toBe("both");
  expect(title("See [[Notes/Plan|the plan]] and [[Other]]")).toBe("See the plan and Other");
  expect(title("Read [the docs](https://example.com)")).toBe("Read the docs");
  expect(title("a_b_c stays")).toBe("a_b_c stays");
});

test("long titles are cut to 200 characters", () => {
  const title = cardTaskFields("x".repeat(500))?.title;
  expect(title).toHaveLength(200);
});

test("reading order is top to bottom, then left to right, then by id", () => {
  const items = [
    { id: "c", x: 0, y: 100 },
    { id: "b", x: 50, y: 0 },
    { id: "z", x: 0, y: 0 },
    { id: "a", x: 0, y: 0 },
  ];
  expect(readingOrder(items).map((i) => i.id)).toEqual(["a", "z", "b", "c"]);
  expect(items[0].id).toBe("c");
});

test("cards roughly on one line read across it", () => {
  const items = [
    { id: "db", x: 580, y: -10, height: 130 },
    { id: "api", x: 280, y: 0, height: 110 },
    { id: "web", x: 0, y: 0, height: 110 },
    { id: "below", x: 0, y: 200, height: 60 },
  ];
  expect(readingOrder(items).map((i) => i.id)).toEqual(["web", "api", "db", "below"]);
  // Without heights, a few pixels apart still count as one row.
  expect(
    readingOrder([
      { id: "b", x: 100, y: 0 },
      { id: "a", x: 0, y: 10 },
    ]).map((i) => i.id),
  ).toEqual(["a", "b"]);
});
