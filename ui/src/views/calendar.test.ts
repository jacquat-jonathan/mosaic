import { expect, test } from "vitest";
import { monthGrid, weekRange } from "./calendar";
import { addDays, startOfWeek } from "./planner/calendarModel";
import { dayStamp } from "../daily";

test("weeks start on Monday and a month shows 6 weeks", () => {
  expect(dayStamp(startOfWeek(new Date(2026, 9, 4)))).toBe("2026-09-28"); // a Sunday
  expect(dayStamp(startOfWeek(new Date(2026, 9, 5)))).toBe("2026-10-05"); // a Monday
  const w = weekRange(new Date(2026, 9, 7));
  expect([dayStamp(w.from), dayStamp(w.to)]).toEqual(["2026-10-05", "2026-10-11"]);
  const m = monthGrid(new Date(2026, 9, 20));
  expect([dayStamp(m.from), dayStamp(m.to)]).toEqual(["2026-09-28", "2026-11-08"]);
  // Across the end of daylight saving time (25 October 2026 in Europe).
  expect(dayStamp(addDays(new Date(2026, 9, 24), 2))).toBe("2026-10-26");
});
