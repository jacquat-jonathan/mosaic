import { describe, expect, test } from "vitest";
import { describeRepeat, nextOccurrence, normalizeTaskRule, repeatChoices } from "./taskRepeat";

// The same cases as core's task_rule_tests (crates/mosaic-core/src/planner/recurrence.rs): the
// browser mock repeats tasks with these functions.
describe("task repeat rules", () => {
  test("are normalized, and only the task subset is accepted", () => {
    expect(normalizeTaskRule("")).toBeNull();
    expect(normalizeTaskRule("rrule:freq=daily")).toBe("FREQ=DAILY");
    expect(normalizeTaskRule("FREQ=WEEKLY;BYDAY=FR,MO,MO;INTERVAL=2;")).toBe("FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,FR");
    expect(normalizeTaskRule("FREQ=YEARLY;INTERVAL=1")).toBe("FREQ=YEARLY");
    for (const [rule, says] of [
      ["FREQ=DAILY;COUNT=3", "COUNT isn't supported"],
      ["FREQ=DAILY;UNTIL=20270101", "UNTIL isn't supported"],
      ["FREQ=WEEKLY;WKST=SU", "WKST isn't supported"],
      ["FREQ=MONTHLY;BYDAY=MO", "BYDAY needs FREQ=WEEKLY"],
      ["FREQ=MONTHLY;BYMONTHDAY=1,15", "one day"],
      ["FREQ=DAILY;INTERVAL=0", "INTERVAL"],
      ["FREQ=DAILY;INTERVAL=+3", "INTERVAL"],
      ["FREQ=MONTHLY;BYMONTHDAY=+3", "one day"],
      ["FREQ=DAILY;FREQ=WEEKLY", "twice"],
      ["INTERVAL=2", "needs FREQ"],
    ])
      expect(() => normalizeTaskRule(rule), rule).toThrow(says);
  });

  test.each([
    ["FREQ=DAILY", "2026-12-14", "2026-12-14", "2026-12-15"],
    ["FREQ=DAILY", "2026-12-01", "2026-12-15", "2026-12-15"],
    ["FREQ=DAILY;INTERVAL=3", "2026-12-01", "2026-12-15", "2026-12-16"],
    ["FREQ=DAILY;INTERVAL=2", "2026-12-20", "2026-12-15", "2026-12-22"],
    ["FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR", "2026-12-18", "2026-12-18", "2026-12-21"],
    ["FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR", "2026-12-19", "2026-12-19", "2026-12-21"],
    ["FREQ=WEEKLY", "2026-12-16", "2026-12-16", "2026-12-23"],
    ["FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,TH", "2026-12-15", "2026-12-15", "2026-12-17"],
    ["FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,TH", "2026-12-17", "2026-12-17", "2026-12-28"],
    ["FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,TH", "2026-12-17", "2027-01-05", "2027-01-11"],
    ["FREQ=MONTHLY;BYMONTHDAY=31", "2027-01-31", "2027-01-31", "2027-02-28"],
    ["FREQ=MONTHLY;BYMONTHDAY=31", "2027-03-31", "2027-03-31", "2027-04-30"],
    ["FREQ=MONTHLY;BYMONTHDAY=31", "2028-01-31", "2028-01-31", "2028-02-29"],
    ["FREQ=MONTHLY", "2027-01-31", "2027-01-31", "2027-02-28"],
    ["FREQ=MONTHLY;INTERVAL=3", "2027-01-10", "2027-05-20", "2027-07-10"],
    ["FREQ=MONTHLY;BYMONTHDAY=20", "2027-01-10", "2027-01-10", "2027-01-20"],
    ["FREQ=YEARLY", "2028-02-29", "2028-02-29", "2029-02-28"],
    ["FREQ=YEARLY", "2028-02-29", "2031-06-01", "2032-02-29"],
    ["FREQ=YEARLY;INTERVAL=4", "2028-02-29", "2028-03-01", "2032-02-29"],
  ])("%s from %s, completed %s, is next due %s", (rule, anchor, completed, next) => {
    expect(nextOccurrence(rule, anchor, completed)).toBe(next);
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
