import { afterEach, expect, test } from "vitest";
import * as format from "./format";
import { install } from "./index";
import { mark } from "./pseudo";

afterEach(() => install({ language: "en" }));

const day = new Date(2026, 10, 4, 14, 5);

test("in English every function passes exactly the locale its call site passed", () => {
  expect(format.number(1234.5)).toBe((1234.5).toLocaleString());
  expect(format.number(1234.5, { maximumFractionDigits: 0 }, "en-US")).toBe("1,235");
  expect(format.date(day, { month: "long" }, [])).toBe(day.toLocaleDateString([], { month: "long" }));
  expect(format.time(day, { hour: "2-digit", minute: "2-digit" }, [])).toBe(
    day.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }),
  );
  expect(format.dateTime(day)).toBe(day.toLocaleString());
  expect(format.relative(-2, "day", { numeric: "auto" }, "en-US")).toBe("2 days ago");
  expect(format.list(["a", "b", "c"], { type: "conjunction" }, "en-US")).toBe("a, b, and c");
  expect(format.monthName(0, "long", "en-US")).toBe("January");
  expect(format.weekdayName(0, "short", "en-US")).toBe("Sun");
  expect(format.weekdayName(6, "long", "en-US")).toBe("Saturday");
});

test("another language formats in its own locale, and the pseudo-locale brackets what it formats", () => {
  install({ language: "de", locale: "de-DE" });
  expect(format.number(1234.5, undefined, "en-US")).toBe("1.234,5");
  expect(format.monthName(2, "long", "en-US")).toBe("März");
  install({ language: "pseudo", locale: "en-US", mark });
  expect(format.number(1234.5)).toBe("⟦1,234.5⟧");
  expect(format.weekdayName(1, "long", [])).toBe("⟦Monday⟧");
});
