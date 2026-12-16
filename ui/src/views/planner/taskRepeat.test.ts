import { describe, expect, test } from "vitest";
import { describeRepeat, nextOccurrence, normalizeTaskRule, repeatChoices } from "./taskRepeat";

import shared from "../../../../fixtures/task-repeat.json";

// fixtures/task-repeat.json holds the cases core's recurrence.rs runs too: the browser mock repeats
// tasks with these functions.
describe("task repeat rules", () => {
  test.each(shared.normalize)("are normalized: $why", ({ rule, normalized }) => {
    expect(normalizeTaskRule(rule)).toBe(normalized);
  });

  test.each(shared.reject)("refuse what core refuses: $why", ({ rule, says }) => {
    expect(() => normalizeTaskRule(rule)).toThrow(says);
  });

  test.each(shared.next)("give the next due date: $why", ({ rule, anchor, notBefore, next }) => {
    expect(nextOccurrence(rule, anchor, notBefore)).toBe(next);
  });

  test("are described for people and offered as choices for the due date", () => {
    expect(describeRepeat(null)).toBe("Doesn't repeat");
    expect(describeRepeat("FREQ=WEEKLY")).toBe("Repeats weekly");
    expect(describeRepeat("FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR")).toBe("Repeats on weekdays");
    expect(describeRepeat("FREQ=WEEKLY;INTERVAL=2;BYDAY=TH")).toBe("Repeats every 2 weeks on Thursday");
    expect(describeRepeat("FREQ=MONTHLY;BYMONTHDAY=31")).toBe("Repeats monthly on day 31");
    expect(repeatChoices("2026-12-15", "FREQ=YEARLY").map((choice) => choice.label)).toEqual([
      "Never",
      "Daily",
      "Weekdays",
      "Weekly on Tuesday",
      "Every 2 weeks",
      "Monthly on day 15",
      "Custom: Repeats yearly",
    ]);
    expect(repeatChoices("2026-12-15", "FREQ=WEEKLY;INTERVAL=2;BYDAY=TU")).toHaveLength(6);
  });
});
