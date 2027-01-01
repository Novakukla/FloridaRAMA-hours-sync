import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";

const MAP_FILE = "data/map-hours.json";
export const TIME_ZONE = "America/New_York";
const clockTime = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

export class HoursDataError extends Error {}

export function todayInEasternTime(now = new Date()) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(now);
  const { year, month, day } = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return `${year}-${month}-${day}`;
}

export function isDate(date) {
  return typeof date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(date) &&
    date >= "0001-01-01" && new Date(`${date}T00:00:00Z`).toJSON()?.slice(0, 10) === date;
}

function indexCalendarDays(days, from, through, errorMessage) {
  if (!Array.isArray(days)) throw new HoursDataError(errorMessage);
  const indexed = new Map();
  for (const { date, closed, open, close } of days) {
    if (!isDate(date) || date < from || date > through || indexed.has(date) ||
        typeof closed !== "boolean" || (!closed && (typeof open !== "string" ||
        typeof close !== "string" || !clockTime.test(open) || !clockTime.test(close) || open >= close))) {
      throw new HoursDataError(errorMessage);
    }
    indexed.set(date, closed ? { date, closed } : { date, closed, open, close });
  }
  return indexed;
}

export function readCalendar(today) {
  const calendar = JSON.parse(readFileSync(MAP_FILE, "utf8"));
  const { timeZone, from, through, days, needsAttention } = calendar;
  if (timeZone !== TIME_ZONE || !isDate(from) || !isDate(through) || today < from || today > through) {
    throw new HoursDataError("Map hours do not cover the current Eastern date.");
  }
  if (!Array.isArray(needsAttention) || needsAttention.some((date) =>
    !isDate(date) || date < from || date > through)) {
    throw new HoursDataError("Map hours are invalid.");
  }
  return {
    through,
    days: indexCalendarDays(days, from, through, "Map hours are invalid."),
    needsAttention: new Set(needsAttention),
  };
}

export function readHoursRecord(file, today, errorMessage) {
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return { checkedOn: null, days: new Map() };
    throw error;
  }
  const { checkedOn, days } = JSON.parse(text);
  if (!isDate(checkedOn) || checkedOn > today) throw new HoursDataError(errorMessage);
  return { checkedOn, days: indexCalendarDays(days, "0001-01-01", "9999-12-31", errorMessage) };
}

export function pendingDates(today, { days, through, needsAttention }, recorded) {
  return allDates(days, recorded).filter((date) => date >= today && date <= through &&
    !(needsAttention.has(date) && !days.has(date)) &&
    !isDeepStrictEqual(days.get(date), recorded.get(date)));
}

export function saveHoursRecord(file, today, { days: calendar, through, needsAttention }, recorded) {
  const days = allDates(calendar, recorded).filter((date) => date >= today)
    .map((date) => date > through || (!calendar.has(date) && needsAttention.has(date))
      ? recorded.get(date) : calendar.get(date)).filter(Boolean);
  const temporaryFile = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(temporaryFile, `${JSON.stringify({ checkedOn: today, days }, null, 2)}\n`, { flag: "wx" });
    renameSync(temporaryFile, file);
  } finally {
    rmSync(temporaryFile, { force: true });
  }
}

function allDates(calendar, recorded) {
  return [...new Set([...calendar.keys(), ...recorded.keys()])].sort();
}
