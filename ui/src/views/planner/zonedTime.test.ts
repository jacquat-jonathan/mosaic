import { describe, expect, it } from "vitest";
import { fromZoned, fromZonedHour, toZoned } from "./zonedTime";

describe("planner zone conversion", () => {
  it("reads an instant's wall clock in any zone", () => {
    expect(toZoned("2026-12-10T14:00:00Z", "Europe/Zurich")).toEqual({ day: "2026-12-10", time: "15:00", hour: 15 });
    expect(toZoned("2026-12-11T01:30:00Z", "America/New_York")).toMatchObject({ day: "2026-12-10", time: "20:30" });
    expect(toZoned("2026-12-10T23:00:00Z", "Europe/Zurich")).toMatchObject({
      day: "2026-12-11",
      time: "00:00",
      hour: 0,
    });
  });
  it("turns a wall clock back into the same instant", () => {
    expect(fromZoned("2026-12-10", "15:00", "Europe/Zurich")).toBe("2026-12-10T14:00:00.000Z");
    expect(fromZoned("2026-07-10", "09:07", "America/New_York")).toBe("2026-07-10T13:07:00.000Z");
    expect(fromZonedHour("2026-12-10", 9.25, "UTC")).toBe("2026-12-10T09:15:00.000Z");
    expect(fromZonedHour("2026-12-10", 25, "UTC")).toBe("2026-12-11T01:00:00.000Z");
  });
  it("moves a time skipped by clocks going forward past the gap", () => {
    // Zurich skips 02:00–03:00 on 2026-03-29.
    expect(fromZoned("2026-03-29", "02:30", "Europe/Zurich")).toBe("2026-03-29T01:30:00.000Z");
    expect(toZoned("2026-03-29T01:30:00Z", "Europe/Zurich").time).toBe("03:30");
    // Havana skips midnight on 2026-03-08.
    expect(fromZoned("2026-03-08", "00:30", "America/Havana")).toBe("2026-03-08T05:30:00.000Z");
  });
  it("takes the first of a time that occurs twice when clocks go back", () => {
    // Zurich shows 02:30 twice on 2026-10-25: 00:30Z (summer time) and 01:30Z.
    expect(fromZoned("2026-10-25", "02:30", "Europe/Zurich")).toBe("2026-10-25T00:30:00.000Z");
  });
});
