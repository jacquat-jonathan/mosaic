/**
 * The planner's one conversion between instants and wall-clock values in an IANA zone. The grid,
 * both editors and drag/resize all go through here, so an item is drawn, edited and moved at the
 * same local time. Stored zones are kept only for recurrence expansion and as a label.
 */

/** The zone the person is viewing the calendar in. */
export const viewerZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

const formatters = new Map<string, Intl.DateTimeFormat>();
const formatter = (zone: string) => {
  let format = formatters.get(zone);
  if (!format) {
    format = new Intl.DateTimeFormat("en-CA", {
      timeZone: zone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    });
    formatters.set(zone, format);
  }
  return format;
};

export type ZonedParts = {
  /** `YYYY-MM-DD` */
  day: string;
  /** `HH:MM` */
  time: string;
  /** Hours since local midnight, with minutes as a fraction. */
  hour: number;
};

/** The wall-clock day and time of an instant in a zone. */
export function toZoned(instant: string | number | Date, zone: string): ZonedParts {
  const parts = formatter(zone).formatToParts(new Date(instant)),
    part = (kind: Intl.DateTimeFormatPartTypes) => parts.find((item) => item.type === kind)?.value ?? "00",
    hour = Number(part("hour")) % 24,
    minute = Number(part("minute"));
  return {
    day: `${part("year")}-${part("month")}-${part("day")}`,
    time: `${String(hour).padStart(2, "0")}:${part("minute")}`,
    hour: hour + minute / 60,
  };
}

const wallClockMs = (ms: number, zone: string) => {
  const parts = formatter(zone).formatToParts(new Date(ms)),
    part = (kind: Intl.DateTimeFormatPartTypes) => Number(parts.find((item) => item.type === kind)?.value);
  return Date.UTC(part("year"), part("month") - 1, part("day"), part("hour") % 24, part("minute"), part("second"));
};

/**
 * The instant at which a zone's clock shows `day` `time` (`HH:MM`). A time that occurs twice
 * (clocks going back) resolves to the first occurrence; a time skipped by clocks going forward
 * moves forward by the gap (02:30 in a 02:00→03:00 gap becomes 03:30), as recurrence does in core.
 */
export function fromZoned(day: string, time: string, zone: string): string {
  const [year, month, date] = day.split("-").map(Number),
    [hour, minute] = time.split(":").map(Number),
    desired = Date.UTC(year, month - 1, date, hour, minute);
  // Each candidate offset is one the zone uses around the desired time.
  const offsets = new Set(
    [-36, -12, 0, 12, 36].map((hours) => {
      const probe = desired + hours * 3600000;
      return wallClockMs(probe, zone) - probe;
    }),
  );
  const matches = [...offsets]
    .map((offset) => desired - offset)
    .filter((candidate) => wallClockMs(candidate, zone) === desired)
    .sort((a, b) => a - b);
  if (matches.length) return new Date(matches[0]).toISOString();
  // In a gap: use the offset in force before it, which lands after the gap by its length.
  const before = desired - 36 * 3600000;
  return new Date(desired - (wallClockMs(before, zone) - before)).toISOString();
}

/** `fromZoned` for a fractional hour on a day. */
export function fromZonedHour(day: string, hour: number, zone: string): string {
  const total = Math.round(hour * 60),
    whole = Math.floor(total / 60),
    minutes = total - whole * 60;
  if (whole >= 24) {
    const next = new Date(`${day}T12:00:00Z`);
    next.setUTCDate(next.getUTCDate() + Math.floor(whole / 24));
    return fromZonedHour(next.toISOString().slice(0, 10), hour - Math.floor(whole / 24) * 24, zone);
  }
  return fromZoned(day, `${String(whole).padStart(2, "0")}:${String(minutes).padStart(2, "0")}`, zone);
}
