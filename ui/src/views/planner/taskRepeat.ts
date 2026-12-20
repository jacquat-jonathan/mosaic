import { t, tc, tn } from "../../i18n";
import { weekdayName } from "../../i18n/format";
// Repeating Board tasks: the rule subset core accepts (crates/mosaic-core/src/planner/recurrence.rs,
// `normalize_task_rule` and `next_occurrence`), the Repeat choices of the task editor and the
// card's label. The browser mock uses the same functions, so it repeats tasks as the app does.

type Frequency = "DAILY" | "WEEKLY" | "MONTHLY" | "YEARLY";

const WEEKDAYS = ["MO", "TU", "WE", "TH", "FR", "SA", "SU"] as const;
/** A weekday's name, 0 = Monday as in `WEEKDAYS`. */
const weekdayNameOf = (index: number) => weekdayName((index + 1) % 7, "long", "en-US");
const WORKWEEK = "MO,TU,WE,TH,FR";

interface TaskRule {
  frequency: Frequency;
  interval: number;
  /** WEEKLY only, Monday first; empty means the anchor's weekday. */
  weekdays: string[];
  /** MONTHLY only; null means the anchor's day of the month. */
  monthDay: number | null;
}

function parseTaskRule(value: string): TaskRule {
  let text = value.trim().toUpperCase();
  if (text.startsWith("RRULE:")) text = text.slice(6);
  let frequency: Frequency | null = null,
    interval: number | null = null,
    weekdays: string[] | null = null,
    monthDay: number | null = null;
  for (const part of text.split(";").filter((item) => item.trim())) {
    const at = part.indexOf("=");
    if (at < 0) throw new Error(`invalid repeat rule part "${part}"`);
    const key = part.slice(0, at),
      field = part.slice(at + 1);
    const duplicate = () => new Error(`repeat rule has ${key} twice`);
    switch (key) {
      case "FREQ":
        if (!["DAILY", "WEEKLY", "MONTHLY", "YEARLY"].includes(field))
          throw new Error("a task repeats DAILY, WEEKLY, MONTHLY or YEARLY");
        if (frequency) throw duplicate();
        frequency = field as Frequency;
        break;
      case "INTERVAL": {
        const parsed = /^\d+$/.test(field) ? Number(field) : 0;
        if (parsed < 1 || parsed > 366) throw new Error("repeat INTERVAL must be 1–366");
        if (interval !== null) throw duplicate();
        interval = parsed;
        break;
      }
      case "BYDAY": {
        const days = field.split(",").map((day) => {
          const trimmed = day.trim();
          if (!(WEEKDAYS as readonly string[]).includes(trimmed))
            throw new Error(`repeat BYDAY takes plain weekdays (MO, TU, …), not "${day}"`);
          return trimmed;
        });
        if (weekdays) throw duplicate();
        weekdays = WEEKDAYS.filter((day) => days.includes(day));
        break;
      }
      case "BYMONTHDAY": {
        const parsed = /^\d+$/.test(field) ? Number(field) : 0;
        if (parsed < 1 || parsed > 31) throw new Error("repeat BYMONTHDAY must be one day, 1–31");
        if (monthDay !== null) throw duplicate();
        monthDay = parsed;
        break;
      }
      case "COUNT":
      case "UNTIL":
        throw new Error(`a task repeats until you turn repeating off, so ${key} isn't supported`);
      default:
        throw new Error(`${key} isn't supported in a task's repeat rule; use FREQ, INTERVAL, BYDAY or BYMONTHDAY`);
    }
  }
  if (!frequency) throw new Error("a repeat rule needs FREQ");
  if (weekdays?.length && frequency !== "WEEKLY") throw new Error("repeat BYDAY needs FREQ=WEEKLY");
  if (monthDay !== null && frequency !== "MONTHLY") throw new Error("repeat BYMONTHDAY needs FREQ=MONTHLY");
  return { frequency, interval: interval ?? 1, weekdays: weekdays ?? [], monthDay };
}

/** The rule in its stored form, or null for an empty one. Throws for anything core refuses. */
export function normalizeTaskRule(value: string): string | null {
  if (!value.trim()) return null;
  const rule = parseTaskRule(value);
  const parts = [`FREQ=${rule.frequency}`];
  if (rule.interval !== 1) parts.push(`INTERVAL=${rule.interval}`);
  if (rule.weekdays.length) parts.push(`BYDAY=${rule.weekdays.join(",")}`);
  if (rule.monthDay !== null) parts.push(`BYMONTHDAY=${rule.monthDay}`);
  return parts.join(";");
}

const DAY_MS = 86_400_000;
const toDays = (iso: string) => Date.parse(`${iso}T00:00:00Z`) / DAY_MS;
const fromDays = (days: number) => new Date(days * DAY_MS).toISOString().slice(0, 10);
/** 0 for Monday. */
const weekdayIndex = (days: number) => (new Date(days * DAY_MS).getUTCDay() + 6) % 7;

/** `day` of the month `months` after the given month, clamped to that month's last day. */
function clampedDay(year: number, month: number, months: number, day: number): number {
  const index = year * 12 + (month - 1) + months,
    y = Math.floor(index / 12),
    m = index - y * 12,
    last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return Date.UTC(y, m, Math.min(day, last)) / DAY_MS;
}

/**
 * The next due date of a repeating task (ISO dates): the first occurrence strictly after `anchor`
 * (the old due date, or the completion day) and not before `notBefore` (the completion day).
 */
export function nextOccurrence(value: string, anchor: string, notBefore: string): string {
  const rule = parseTaskRule(value),
    start = toDays(anchor),
    floor = Math.max(start + 1, toDays(notBefore));
  switch (rule.frequency) {
    case "DAILY":
      return fromDays(start + Math.ceil((floor - start) / rule.interval) * rule.interval);
    case "WEEKLY": {
      const wanted = rule.weekdays.length ? rule.weekdays : [WEEKDAYS[weekdayIndex(start)]],
        firstWeek = start - weekdayIndex(start);
      for (let day = floor; day < floor + 7 * rule.interval + 7; day++) {
        const weeks = Math.round((day - weekdayIndex(day) - firstWeek) / 7);
        if (weeks % rule.interval === 0 && wanted.includes(WEEKDAYS[weekdayIndex(day)])) return fromDays(day);
      }
      throw new Error("the next repeat would be too far in the future");
    }
    default: {
      const [year, month, dayOfMonth] = anchor.split("-").map(Number),
        [floorYear, floorMonth] = fromDays(floor).split("-").map(Number),
        step = rule.frequency === "MONTHLY" ? rule.interval : rule.interval * 12,
        day = rule.frequency === "MONTHLY" ? (rule.monthDay ?? dayOfMonth) : dayOfMonth,
        toFloor = Math.max(0, (floorYear - year) * 12 + floorMonth - month);
      for (let months = Math.max(0, Math.floor(toFloor / step) - 1) * step; ; months += step) {
        const date = clampedDay(year, month, months, day);
        if (date >= floor) return fromDays(date);
      }
    }
  }
}

/** "Repeats weekly", for the card's icon and the editor. */
export function describeRepeat(value: string | null): string {
  if (!value) return t("Doesn't repeat");
  let rule: TaskRule;
  try {
    rule = parseTaskRule(value);
  } catch {
    return t("Repeats ({rule})", { rule: value });
  }
  if (rule.frequency === "WEEKLY" && rule.weekdays.join(",") === WORKWEEK && rule.interval === 1)
    return t("Repeats on weekdays");
  const n = rule.interval;
  const every = {
    DAILY: () => (n === 1 ? t("Repeats daily") : tn(n, "Repeats every {count} days", "Repeats every {count} days")),
    WEEKLY: () => (n === 1 ? t("Repeats weekly") : tn(n, "Repeats every {count} weeks", "Repeats every {count} weeks")),
    MONTHLY: () =>
      n === 1 ? t("Repeats monthly") : tn(n, "Repeats every {count} months", "Repeats every {count} months"),
    YEARLY: () => (n === 1 ? t("Repeats yearly") : tn(n, "Repeats every {count} years", "Repeats every {count} years")),
  }[rule.frequency]();
  if (rule.weekdays.length)
    return tc("repeat", "{every} on {days}", {
      every,
      days: rule.weekdays.map((day) => weekdayNameOf(WEEKDAYS.indexOf(day as never))).join(", "),
    });
  if (rule.monthDay !== null) return tc("repeat", "{every} on day {day}", { every, day: rule.monthDay });
  return every;
}

export interface RepeatChoice {
  /** The rule this choice writes, or "" for Never. */
  rule: string;
  label: string;
}

/**
 * The editor's Repeat choices for a task due on `anchor` (its due date, else today): Never, Daily,
 * Weekdays, Weekly on <day>, Every 2 weeks, Monthly on day N, and Custom when the task has a rule
 * none of these write (one an AI set, say).
 */
export function repeatChoices(anchor: string, current: string | null): RepeatChoice[] {
  const days = toDays(anchor),
    weekday = WEEKDAYS[weekdayIndex(days)],
    dayOfMonth = Number(anchor.slice(8, 10));
  const choices: RepeatChoice[] = [
    { rule: "", label: t("Never") },
    { rule: "FREQ=DAILY", label: t("Daily") },
    { rule: `FREQ=WEEKLY;BYDAY=${WORKWEEK}`, label: t("Weekdays") },
    {
      rule: `FREQ=WEEKLY;BYDAY=${weekday}`,
      label: t("Weekly on {day}", { day: weekdayNameOf(weekdayIndex(days)) }),
    },
    { rule: `FREQ=WEEKLY;INTERVAL=2;BYDAY=${weekday}`, label: t("Every 2 weeks") },
    { rule: `FREQ=MONTHLY;BYMONTHDAY=${dayOfMonth}`, label: t("Monthly on day {dayOfMonth}", { dayOfMonth }) },
  ];
  if (current && !choices.some((choice) => choice.rule === current))
    choices.push({ rule: current, label: t("Custom: {rule}", { rule: describeRepeat(current) }) });
  return choices;
}
