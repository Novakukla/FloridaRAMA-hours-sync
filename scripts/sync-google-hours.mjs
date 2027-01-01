import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { GoogleHoursError, googleRequest, LOCATION_HOST, LOCATION_NAME, requestToken } from "./google-hours-api.mjs";
import { NORMAL_HOURS_BY_WEEKDAY } from "./sync-hours-data.mjs";

const MAP_FILE = "data/map-hours.json";
const SENT_FILE = "data/google-hours-sent.json";
const TIME_ZONE = "America/New_York";
const WEEKDAYS = ["SUNDAY", "MONDAY", "TUESDAY", "WEDNESDAY", "THURSDAY", "FRIDAY", "SATURDAY"];
const clockTime = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

function todayInEasternTime() {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(new Date());
  const { year, month, day } = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return `${year}-${month}-${day}`;
}

function isDate(date) {
  return typeof date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(date) &&
    date >= "0001-01-01" && new Date(`${date}T00:00:00Z`).toJSON()?.slice(0, 10) === date;
}

function indexCalendarDays(days, from, through, errorMessage) {
  if (!Array.isArray(days)) throw new GoogleHoursError(errorMessage);
  const indexed = new Map();
  for (const { date, closed, open, close } of days) {
    if (!isDate(date) || date < from || date > through || indexed.has(date) ||
        typeof closed !== "boolean" || (!closed && (typeof open !== "string" ||
        typeof close !== "string" || !clockTime.test(open) || !clockTime.test(close) || open >= close))) {
      throw new GoogleHoursError(errorMessage);
    }
    indexed.set(date, closed ? { date, closed } : { date, closed, open, close });
  }
  return indexed;
}

function readCalendar(today) {
  const calendar = JSON.parse(readFileSync(MAP_FILE, "utf8"));
  const { timeZone, from, through, days, needsAttention } = calendar;
  if (timeZone !== TIME_ZONE || !isDate(from) || !isDate(through) || today < from || today > through) {
    throw new GoogleHoursError("Map hours do not cover the current Eastern date.");
  }
  if (!Array.isArray(needsAttention) || needsAttention.some((date) =>
    !isDate(date) || date < from || date > through)) {
    throw new GoogleHoursError("Map hours are invalid.");
  }
  return {
    through,
    days: indexCalendarDays(days, from, through, "Map hours are invalid."),
    needsAttention: new Set(needsAttention),
  };
}

function readSentDays(today) {
  let text;
  try {
    text = readFileSync(SENT_FILE, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return { checkedOn: null, days: new Map() };
    throw error;
  }
  const { checkedOn, days } = JSON.parse(text);
  const errorMessage = "Google hours state is invalid.";
  if (!isDate(checkedOn) || checkedOn > today) throw new GoogleHoursError(errorMessage);
  return { checkedOn, days: indexCalendarDays(days, "0001-01-01", "9999-12-31", errorMessage) };
}

function saveSentDays(today, calendar, sent, through, needsAttention) {
  const dates = [...new Set([...calendar.keys(), ...sent.keys()])].sort();
  const days = dates.filter((date) => date >= today)
    .map((date) => date > through || (!calendar.has(date) && needsAttention.has(date))
      ? sent.get(date) : calendar.get(date)).filter(Boolean);
  const temporaryFile = `${SENT_FILE}.${process.pid}.tmp`;
  try {
    writeFileSync(temporaryFile, `${JSON.stringify({ checkedOn: today, days }, null, 2)}\n`, { flag: "wx" });
    renameSync(temporaryFile, SENT_FILE);
  } finally {
    rmSync(temporaryFile, { force: true });
  }
}

function googleDate(date) {
  const [year, month, day] = date.split("-").map(Number);
  return { year, month, day };
}

function dateKey(date) {
  const { year, month, day } = date ?? {};
  const key = [year, month, day].map((value, index) => String(value).padStart(index === 0 ? 4 : 2, "0")).join("-");
  if (![year, month, day].every(Number.isInteger) || !isDate(key)) {
    throw new GoogleHoursError("Google returned an invalid special hours date.");
  }
  return key;
}

function googleTime(time) {
  const [hours, minutes] = time.split(":").map(Number);
  return { hours, minutes };
}

function normalizeTime(time) {
  if (!time || typeof time !== "object" || Array.isArray(time)) {
    throw new GoogleHoursError("Google returned an invalid time of day.");
  }
  const { hours = 0, minutes = 0, seconds = 0, nanos = 0 } = time;
  if (![hours, minutes, seconds, nanos].every(Number.isInteger) ||
      hours < 0 || hours > 24 || minutes < 0 || minutes > 59 ||
      seconds < 0 || seconds > 59 || nanos < 0 || nanos > 999_999_999 ||
      (hours === 24 && (minutes || seconds || nanos))) {
    throw new GoogleHoursError("Google returned an invalid time of day.");
  }
  return { hours, minutes, ...(seconds && { seconds }), ...(nanos && { nanos }) };
}

function regularHoursMismatches(location) {
  const periods = location.regularHours?.periods ?? [];
  if (!Array.isArray(periods) || periods.some((period) =>
    !WEEKDAYS.includes(period?.openDay) || !WEEKDAYS.includes(period?.closeDay))) {
    throw new GoogleHoursError("Google returned invalid regular hours.");
  }
  return WEEKDAYS.filter((day, index) => {
    const actual = periods.filter((period) => period.openDay === day);
    const expected = NORMAL_HOURS_BY_WEEKDAY[index];
    if (!expected) return actual.length !== 0;
    return actual.length !== 1 || actual[0].closeDay !== day ||
      !isDeepStrictEqual(normalizeTime(actual[0].openTime ?? {}), googleTime(expected.open)) ||
      !isDeepStrictEqual(normalizeTime(actual[0].closeTime ?? {}), googleTime(expected.close));
  });
}

function normalizePeriod(period) {
  const start = dateKey(period.startDate);
  const startDate = googleDate(start);
  if (period.closed === true) return { startDate, closed: true };
  if (period.closed !== undefined && period.closed !== false) {
    throw new GoogleHoursError("Google returned an invalid special hours period.");
  }
  const end = period.endDate === undefined ? start : dateKey(period.endDate);
  // An explicit same-day end date and an omitted end date mean the same thing.
  return { startDate, ...(end !== start && { endDate: googleDate(end) }),
    openTime: normalizeTime(period.openTime), closeTime: normalizeTime(period.closeTime) };
}

function indexGooglePeriods(location) {
  const { specialHours } = location;
  if (specialHours != null && (typeof specialHours !== "object" || Array.isArray(specialHours))) {
    throw new GoogleHoursError("Google returned invalid special hours.");
  }
  const periods = specialHours?.specialHourPeriods ?? [];
  if (!Array.isArray(periods)) throw new GoogleHoursError("Google returned invalid special hours.");
  const indexed = new Map();
  for (const period of periods.map(normalizePeriod)) {
    const date = dateKey(period.startDate);
    if (!indexed.has(date)) indexed.set(date, []);
    indexed.get(date).push(period);
  }
  for (const group of indexed.values()) {
    group.sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)));
  }
  return indexed;
}

function toGooglePeriod({ date, closed, open, close }) {
  const startDate = googleDate(date);
  return closed ? { startDate, closed } : { startDate, openTime: googleTime(open), closeTime: googleTime(close) };
}

function formatGoogleHours(periods) {
  if (!periods?.length) return "none";
  return periods.map((period) => {
    if (period.closed) return "Closed";
    const time = ({ hours = 0, minutes = 0 }) => `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}`;
    const end = period.endDate ? ` (ends ${dateKey(period.endDate)})` : "";
    return `${time(period.openTime)}-${time(period.closeTime)}${end}`;
  }).join("; ");
}

function reportCheck(pending, calendar, current, merged, today, through, needsAttention) {
  const changes = pending.length ? [...new Set([...current.keys(), ...merged.keys()])].sort() : [];
  for (const date of changes) {
    if (date < today) continue;
    const before = current.get(date);
    const after = merged.get(date);
    if (isDeepStrictEqual(before, after)) continue;
    const action = !before ? "Add" : !after ? "Remove" : "Change";
    console.log(`${action} ${date}: ${formatGoogleHours(before)} -> ${formatGoogleHours(after)}`);
  }
  for (const date of [...current.keys()].sort()) {
    if (date >= today && !calendar.has(date) && !needsAttention.has(date) && merged.has(date)) {
      console.log(`Google only ${date}: ${formatGoogleHours(current.get(date))} -> ${formatGoogleHours(merged.get(date))}`);
    }
  }
  for (const date of [...needsAttention].sort()) {
    if (date >= today && date <= through && !calendar.has(date)) {
      console.log(`Held ${date}: ${formatGoogleHours(current.get(date))} -> ${formatGoogleHours(merged.get(date))}`);
    }
  }
}

async function main() {
  const mode = process.env.GOOGLE_HOURS_MODE || "off";
  if (mode === "off" || (mode === "check" && process.env.GITHUB_EVENT_NAME !== "workflow_dispatch")) return;
  if (mode !== "live" && mode !== "check") throw new GoogleHoursError("Invalid Google hours mode.");

  const today = todayInEasternTime();
  const { days: calendar, through, needsAttention } = readCalendar(today);
  const { days: sent, checkedOn } = readSentDays(today);
  const dates = [...new Set([...calendar.keys(), ...sent.keys()])].sort();
  const pending = dates.filter((date) => date >= today && date <= through &&
    !(needsAttention.has(date) && !calendar.has(date)) &&
    !isDeepStrictEqual(calendar.get(date), sent.get(date)));
  if (mode === "live" && pending.length === 0 && checkedOn === today) {
    console.log("No pending Google hours changes. Daily check already complete.");
    return;
  }

  const { GOOGLE_HOURS_CLIENT_ID: client_id, GOOGLE_HOURS_CLIENT_SECRET: client_secret,
    GOOGLE_HOURS_REFRESH_TOKEN: refresh_token, GOOGLE_HOURS_LOCATION: location } = process.env;
  if (!client_id || !client_secret || !refresh_token || !LOCATION_NAME.test(location)) {
    throw new GoogleHoursError("Google hours credentials or location are missing or invalid.");
  }
  const token = await requestToken("Google token refresh", {
    client_id, client_secret, refresh_token, grant_type: "refresh_token",
  });
  if (typeof token.access_token !== "string" || !token.access_token) {
    throw new GoogleHoursError("Google token refresh returned an invalid response.");
  }
  const auth = { Authorization: `Bearer ${token.access_token}` };
  const endpoint = `${LOCATION_HOST}/v1/${location}`;
  const readLocation = () => googleRequest("Google hours read", `${endpoint}?readMask=regularHours,specialHours`, {
    method: "GET", headers: auth,
  });
  const listing = await readLocation();
  const current = indexGooglePeriods(listing);
  const merged = new Map();
  for (const [date, periods] of current) {
    const active = periods.filter((period) =>
      (period.endDate ? dateKey(period.endDate) : dateKey(period.startDate)) >= today);
    if (active.length) merged.set(date, active);
  }
  for (const date of pending) {
    if (calendar.has(date)) merged.set(date, [toGooglePeriod(calendar.get(date))]);
    else merged.delete(date);
  }
  const mismatches = regularHoursMismatches(listing);
  if (mode === "check") reportCheck(pending, calendar, current, merged, today, through, needsAttention);

  if (pending.length) {
    const specialHourPeriods = [...merged.keys()].sort().flatMap((date) => merged.get(date));
    const patch = (operation, query) => googleRequest(operation, `${endpoint}?updateMask=specialHours${query}`, {
      method: "PATCH",
      headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify({ specialHours: { specialHourPeriods } }),
    }, { readJson: false });
    await patch("Google hours validation", "&validateOnly=true");
    if (mode === "live") {
      const fresh = await readLocation();
      if (!isDeepStrictEqual(indexGooglePeriods(fresh), current)) {
        throw new GoogleHoursError("Google special hours changed during validation; will try again next run.");
      }
      await patch("Google hours write", "");
      const accepted = await readLocation();
      if (!accepted.regularHours || !isDeepStrictEqual(indexGooglePeriods(accepted), merged)) {
        throw new GoogleHoursError("Google special hours read-back did not match the write.");
      }
    }
  }
  if (mode === "live") {
    saveSentDays(today, calendar, sent, through, needsAttention);
  }
  if (mismatches.length) {
    const weekdays = mismatches.map((day) => day[0] + day.slice(1).toLowerCase());
    throw new GoogleHoursError(`Google regular hours differ on ${weekdays.join(", ")}.`);
  }
  if (mode === "live") {
    console.log(pending.length ? "Google special hours updated and verified." : "Google regular hours checked.");
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  main().catch((error) => {
    console.error(error instanceof GoogleHoursError ? error.message : "Google hours sync failed.");
    process.exitCode = 1;
  });
}
