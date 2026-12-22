import { expect, test, vi } from "vitest";
import shared from "../../fixtures/daily-notes.json";
import { api } from "./ipc/api";
import { resetMock } from "./ipc/mock";
import { dailyDate, dailyPath, dayStamp, ensureDailyNote, fillTemplate } from "./daily";

const day = new Date(2026, 9, 2, 9, 5);

test("daily notes are named by date, in their folder", () => {
  expect(dayStamp(day)).toBe("2026-10-02");
  expect(dailyPath("Daily", day)).toBe("Daily/2026-10-02.md");
  expect(dailyPath("/Journal/", day)).toBe("Journal/2026-10-02.md");
  expect(dailyPath("", day)).toBe("2026-10-02.md");
});

// fixtures/daily-notes.json holds the cases core's preferences.rs runs too.
test.each(shared.path)("a day's note is named as core names it: $why", ({ folder, format, date, path }) => {
  expect(dailyPath(folder, new Date(`${date}T12:00`), format)).toBe(path);
});

test.each(shared.dayOf)("a note is a daily note as core says: $why", ({ format, path, date }) => {
  expect(dailyDate(path, format)).toBe(date);
});

test("templates get the date, weekday and time", () => {
  expect(fillTemplate("# {{title}}\n{{weekday}} at {{ time }}\n{{unknown}}", day)).toBe(
    "# 2026-10-02\nFriday at 09:05\n{{unknown}}",
  );
});

test("a daily note template that isn't there is reported, quoted, and the note starts empty", async () => {
  const warn = vi.fn();
  const path = await ensureDailyNote(new Date(2031, 0, 15, 12), {
    prefs: { daily_folder: "Daily", daily_template: "Templates/Gone", daily_format: "YYYY-MM-DD" },
    entries: [],
    warn,
  });
  expect(path).toBe("Daily/2031-01-15.md");
  expect(warn).toHaveBeenCalledWith("The daily note template “Templates/Gone” wasn't found; the note starts empty.");
});

test("a new daily note leaves the unchecked boxes of the last one where they are", async () => {
  resetMock();
  await api.openVault("/mock/vault");
  const yesterday = new Date();
  yesterday.setDate(yesterday.getDate() - 1);
  const before = dailyPath("Journal", yesterday);
  const content = "# Before\n\n- [ ] Not finished\n- [x] Finished\n";
  await api.create(before, content);
  const path = await ensureDailyNote(new Date(), {
    prefs: { daily_folder: "Journal", daily_template: "", daily_format: "YYYY-MM-DD" },
    entries: [],
    warn: vi.fn(),
  });
  expect((await api.read(before)).content).toBe(content);
  expect((await api.read(path)).content).not.toContain("Not finished");
});
