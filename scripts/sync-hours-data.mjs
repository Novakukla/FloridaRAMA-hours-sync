import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ICS_URL = process.env.PRIVATE_ICS_URL;
let failedHttpStatus = null;

const LOOKAHEAD_DAYS = 45;
const NORMAL_HOURS_BY_WEEKDAY = {
  0: { open: "10:00", close: "20:00" },
  1: { open: "12:00", close: "20:00" },
  2: null,
  3: null,
  4: { open: "12:00", close: "20:00" },
  5: { open: "12:00", close: "20:00" },
  6: { open: "10:00", close: "20:00" },
};

function unfoldIcsLines(icsText) {
  return icsText.replace(/\r\n/g, "\n").replace(/\r/g, "\n").replace(/\n[ \t]/g, "");
}

function parseIcsDate(value) {
  if (!value) {
    return null;
  }

  if (/^\d{8}$/.test(value)) {
    const year = Number(value.slice(0, 4));
    const month = Number(value.slice(4, 6)) - 1;
    const day = Number(value.slice(6, 8));
    return new Date(year, month, day, 0, 0, 0, 0);
  }

  if (/^\d{8}T\d{6}Z$/.test(value)) {
    const year = Number(value.slice(0, 4));
    const month = Number(value.slice(4, 6)) - 1;
    const day = Number(value.slice(6, 8));
    const hours = Number(value.slice(9, 11));
    const minutes = Number(value.slice(11, 13));
    const seconds = Number(value.slice(13, 15));
    return new Date(Date.UTC(year, month, day, hours, minutes, seconds));
  }

  if (/^\d{8}T\d{6}$/.test(value)) {
    const year = Number(value.slice(0, 4));
    const month = Number(value.slice(4, 6)) - 1;
    const day = Number(value.slice(6, 8));
    const hours = Number(value.slice(9, 11));
    const minutes = Number(value.slice(11, 13));
    const seconds = Number(value.slice(13, 15));
    return new Date(year, month, day, hours, minutes, seconds);
  }

  const fallback = new Date(value);
  return Number.isNaN(fallback.getTime()) ? null : fallback;
}

function decodeIcsText(text) {
  return text.replace(/\\n/g, "\n").replace(/\\,/g, ",").replace(/\\;/g, ";").replace(/\\\\/g, "\\");
}

function parseIcsEvents(icsText) {
  const unfolded = unfoldIcsLines(icsText);
  const lines = unfolded.split("\n");
  const events = [];
  let current = null;

  for (const rawLine of lines) {
    const line = rawLine.trimEnd();

    if (line === "BEGIN:VEVENT") {
      current = {};
      continue;
    }

    if (line === "END:VEVENT") {
      if ((current?.start && current?.end) ||
          (current?.uid && current?.recurrenceId && current?.status === "CANCELLED")) {
        events.push(current);
      }
      current = null;
      continue;
    }

    if (!current || !line || !line.includes(":")) {
      continue;
    }

    const [left, ...valueParts] = line.split(":");
    const value = valueParts.join(":");
    const fieldName = left.split(";")[0].toUpperCase();

    if (fieldName === "SUMMARY") {
      current.summary = decodeIcsText(value);
    } else if (fieldName === "UID") {
      current.uid = value;
    } else if (fieldName === "RECURRENCE-ID") {
      current.recurrenceId = value;
    } else if (fieldName === "DTSTART") {
      current.start = parseIcsDate(value);
      current.isAllDay = /^\d{8}$/.test(value);
    } else if (fieldName === "DTEND") {
      current.end = parseIcsDate(value);
    } else if (fieldName === "STATUS") {
      current.status = value;
    } else if (fieldName === "RRULE") {
      current.rrule = value;
    }
  }

  return events;
}

function parseNoteFromSummary(summary) {
  const match = (summary || "").trim().match(/^NOTE:\s*(.+)$/i);
  return match ? match[1].trim() : "";
}

function isNoteEvent(event) {
  return Boolean(parseNoteFromSummary(event.summary));
}

function parseRRule(rruleText) {
  const parts = (rruleText || "").split(";");
  const rrule = {};

  for (const part of parts) {
    if (!part.includes("=")) {
      continue;
    }
    const [key, value] = part.split("=");
    rrule[key.toUpperCase()] = value;
  }

  return rrule;
}

function startOfWeek(date) {
  const result = new Date(date);
  const day = result.getDay();
  result.setHours(0, 0, 0, 0);
  result.setDate(result.getDate() - day);
  return result;
}

function addDays(date, days) {
  const result = new Date(date);
  result.setDate(result.getDate() + days);
  return result;
}

function calendarDayNumber(date) {
  return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / (24 * 60 * 60 * 1000);
}

function makeSyntheticOccurrence(event, startDate, durationMs) {
  return {
    ...event,
    synthetic: true,
    start: startDate,
    end: event.isAllDay
      ? addDays(startDate, calendarDayNumber(event.end) - calendarDayNumber(event.start))
      : new Date(startDate.getTime() + durationMs),
  };
}

function getNextRecurringOccurrence(event, now) {
  if (!event.rrule || !event.start || !event.end) {
    return null;
  }

  const rrule = parseRRule(event.rrule);
  const freq = (rrule.FREQ || "").toUpperCase();
  const interval = Math.max(1, Number(rrule.INTERVAL || 1));
  const until = parseIcsDate(rrule.UNTIL || "");
  const durationMs = event.end.getTime() - event.start.getTime();

  if (durationMs <= 0) {
    return null;
  }

  const isWithinUntil = (startDate) => {
    if (!until) {
      return true;
    }
    return startDate.getTime() <= until.getTime();
  };

  if (freq === "DAILY") {
    let startDate = new Date(event.start);

    if (startDate.getTime() < now.getTime()) {
      const diffDays = calendarDayNumber(now) - calendarDayNumber(startDate);
      const jumps = Math.floor(diffDays / interval);
      startDate = addDays(startDate, jumps * interval);

      while (makeSyntheticOccurrence(event, startDate, durationMs).end < now) {
        startDate = addDays(startDate, interval);
      }
    }

    if (!isWithinUntil(startDate)) {
      return null;
    }

    return makeSyntheticOccurrence(event, startDate, durationMs);
  }

  if (freq === "WEEKLY") {
    const byDayMap = { SU: 0, MO: 1, TU: 2, WE: 3, TH: 4, FR: 5, SA: 6 };
    const byDays = (rrule.BYDAY || "")
      .split(",")
      .map((value) => byDayMap[value])
      .filter((value) => value !== undefined);

    const allowedDays = byDays.length ? byDays : [event.start.getDay()];
    const originWeek = startOfWeek(event.start);
    const searchStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());

    for (let offset = 0; offset <= 370; offset++) {
      const probeDate = addDays(searchStart, offset);
      if (!allowedDays.includes(probeDate.getDay())) {
        continue;
      }

      const probeWeek = startOfWeek(probeDate);
      const weekDiff = (calendarDayNumber(probeWeek) - calendarDayNumber(originWeek)) / 7;
      if (weekDiff < 0 || weekDiff % interval !== 0) {
        continue;
      }

      const occurrenceStart = new Date(probeDate);
      occurrenceStart.setHours(
        event.start.getHours(),
        event.start.getMinutes(),
        event.start.getSeconds(),
        event.start.getMilliseconds()
      );

      if (makeSyntheticOccurrence(event, occurrenceStart, durationMs).end < now) {
        continue;
      }

      if (!isWithinUntil(occurrenceStart)) {
        return null;
      }

      return makeSyntheticOccurrence(event, occurrenceStart, durationMs);
    }
  }

  return null;
}

function getRecurringOccurrencesInRange(event, rangeStart, rangeEnd, now = new Date()) {
  if (!event.rrule || !event.start || !event.end) {
    return [event];
  }

  const rrule = parseRRule(event.rrule);
  const freq = (rrule.FREQ || "").toUpperCase();
  const interval = Math.max(1, Number(rrule.INTERVAL || 1));
  const until = parseIcsDate(rrule.UNTIL || "");
  const durationMs = event.end.getTime() - event.start.getTime();

  if (durationMs <= 0 || rangeEnd.getTime() < rangeStart.getTime()) {
    return [];
  }

  // EXDATE is not parsed. The open-windows builder resolves RECURRENCE-ID replacements separately.
  const isWithinUntil = (startDate) => {
    if (!until) {
      return true;
    }
    return startDate.getTime() <= until.getTime();
  };

  const isWithinRange = (startDate) =>
    startDate.getTime() >= rangeStart.getTime() && startDate.getTime() <= rangeEnd.getTime();

  if (freq === "DAILY") {
    const occurrences = [];
    let startDate = new Date(event.start);

    if (startDate.getTime() < rangeStart.getTime()) {
      const diffDays = calendarDayNumber(rangeStart) - calendarDayNumber(startDate);
      const jumps = Math.floor(diffDays / interval);
      startDate = addDays(startDate, jumps * interval);

      while (startDate.getTime() < rangeStart.getTime()) {
        startDate = addDays(startDate, interval);
      }
    }

    while (startDate.getTime() <= rangeEnd.getTime() && isWithinUntil(startDate)) {
      if (isWithinRange(startDate)) {
        occurrences.push(makeSyntheticOccurrence(event, new Date(startDate), durationMs));
      }
      startDate = addDays(startDate, interval);
    }

    return occurrences;
  }

  if (freq === "WEEKLY") {
    const byDayMap = { SU: 0, MO: 1, TU: 2, WE: 3, TH: 4, FR: 5, SA: 6 };
    const byDays = (rrule.BYDAY || "")
      .split(",")
      .map((value) => byDayMap[value])
      .filter((value) => value !== undefined);

    const allowedDays = byDays.length ? byDays : [event.start.getDay()];
    const originWeek = startOfWeek(event.start);
    const searchStart = new Date(rangeStart.getFullYear(), rangeStart.getMonth(), rangeStart.getDate());
    const occurrences = [];

    for (let offset = 0; ; offset++) {
      const probeDate = addDays(searchStart, offset);
      if (probeDate.getTime() > rangeEnd.getTime()) {
        break;
      }

      if (!allowedDays.includes(probeDate.getDay())) {
        continue;
      }

      const probeWeek = startOfWeek(probeDate);
      const weekDiff = (calendarDayNumber(probeWeek) - calendarDayNumber(originWeek)) / 7;
      if (weekDiff < 0 || weekDiff % interval !== 0) {
        continue;
      }

      const occurrenceStart = new Date(probeDate);
      occurrenceStart.setHours(
        event.start.getHours(),
        event.start.getMinutes(),
        event.start.getSeconds(),
        event.start.getMilliseconds()
      );

      if (occurrenceStart.getTime() < event.start.getTime() || !isWithinRange(occurrenceStart)) {
        continue;
      }

      if (!isWithinUntil(occurrenceStart)) {
        break;
      }

      occurrences.push(makeSyntheticOccurrence(event, occurrenceStart, durationMs));
    }

    return occurrences;
  }

  return [event];
}

function getDisplayEvents(events, now) {
  const displayEvents = [];

  for (const event of events) {
    if (!event.start || !event.end) {
      continue;
    }

    if (event.end.getTime() >= now.getTime()) {
      displayEvents.push(event);
      continue;
    }

    const recurringOccurrence = getNextRecurringOccurrence(event, now);
    if (recurringOccurrence) {
      displayEvents.push(recurringOccurrence);
    }
  }

  return displayEvents;
}

function formatDayLabel(date) {
  return date.toLocaleDateString(undefined, {
    weekday: "long",
  });
}

function toDateKey(date) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function formatScrapedTime(timeText) {
  const value = (timeText || "").trim().toLowerCase();
  if (!value) {
    return "";
  }

  const normalized = value
    .replace(/\s+/g, "")
    .replace(/a\.m\./g, "am")
    .replace(/p\.m\./g, "pm")
    .replace(/a\.m/g, "am")
    .replace(/p\.m/g, "pm");

  const match = normalized.match(/^(\d{1,2})(?::(\d{2}))?(am|pm)?$/i);
  if (!match) {
    return timeText;
  }

  const hour = Number(match[1]);
  const minutes = match[2];
  const meridiem = match[3] ? ` ${match[3].toLowerCase()}` : "";
  return `${hour}${minutes ? `:${minutes}` : ""}${meridiem}`;
}

function parseHoursFromSummary(summary) {
  const text = (summary || "").trim();
  if (!text) {
    return { open: "", close: "", special: "" };
  }

  if (/\bclosed\b/i.test(text)) {
    return { open: "Closed", close: "Closed", special: "" };
  }

  const rangeRegex = /(\d{1,2}(?::\d{2})?\s*(?:a\.?m\.?|p\.?m\.?)?)\s*(?:-|–|to)\s*(\d{1,2}(?::\d{2})?\s*(?:a\.?m\.?|p\.?m\.?)?)/i;
  const rangeMatch = text.match(rangeRegex);

  if (!rangeMatch) {
    return { open: "", close: "", special: text };
  }

  const open = formatScrapedTime(rangeMatch[1]);
  const close = formatScrapedTime(rangeMatch[2]);
  const special = text
    .replace(rangeRegex, "")
    .replace(/\b(open|exhibit|hours?)\b/gi, "")
    .replace(/[-–:]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  return { open, close, special };
}

function buildSevenDayHours(events, now = new Date()) {
  const today = new Date(now);
  today.setHours(0, 0, 0, 0);

  const eventsByDate = new Map();

  function scoreEventForDay(event) {
    const summary = (event.summary || "").toLowerCase();
    let score = 0;

    if (!event.synthetic) {
      score += 3;
    }
    if (event.recurrenceId) {
      score += 4;
    }
    if (/\b(limited|special|bonus|closed)\b/.test(summary)) {
      score += 2;
    }
    return score;
  }

  function choosePreferredEvent(existing, candidate) {
    if (!existing) {
      return candidate;
    }

    const existingScore = scoreEventForDay(existing);
    const candidateScore = scoreEventForDay(candidate);

    if (candidateScore !== existingScore) {
      return candidateScore > existingScore ? candidate : existing;
    }

    return candidate.start.getTime() >= existing.start.getTime() ? candidate : existing;
  }

  for (const event of events) {
    if (isNoteEvent(event)) {
      continue;
    }

    const key = toDateKey(event.start);
    const existing = eventsByDate.get(key) || [];
    existing.push(event);
    eventsByDate.set(key, existing);
  }

  const rows = [];
  for (let offset = 0; offset < 7; offset++) {
    const date = new Date(today);
    date.setDate(today.getDate() + offset);
    const key = toDateKey(date);
    const dayEvents = eventsByDate.get(key) || [];
    const normal = NORMAL_HOURS_BY_WEEKDAY[date.getDay()] || null;

    let preferredCandidate = null;
    for (const event of dayEvents) {
      const actual = parseSpecialHoursFromSummary(event.summary || "");
      const type = classifyDifference(normal, actual);
      if (!type) {
        continue;
      }
      preferredCandidate = choosePreferredSpecialCandidate(preferredCandidate, { event, actual, type });
    }

    if (preferredCandidate) {
      const { actual } = preferredCandidate;
      const isOpen = !actual.isClosed && actual.openMinutes !== null && actual.closeMinutes !== null;
      rows.push({
        day: offset === 0 ? "Today" : formatDayLabel(date),
        open: isOpen ? formatLabelTime(actual.openMinutes) : "Closed",
        close: isOpen ? formatLabelTime(actual.closeMinutes) : "Closed",
      });
      continue;
    }

    const event = dayEvents.reduce((preferred, candidate) => choosePreferredEvent(preferred, candidate), null);
    if (!event) {
      rows.push({
        day: offset === 0 ? "Today" : formatDayLabel(date),
        open: "Closed",
        close: "Closed",
      });
      continue;
    }

    const parsed = parseHoursFromSummary(event.summary);
    rows.push({
      day: offset === 0 ? "Today" : formatDayLabel(date),
      open: parsed.open || "Closed",
      close: parsed.close || "Closed",
    });
  }

  return rows;
}

function formatDay(date) {
  return date.toLocaleDateString(undefined, { weekday: "short" });
}

function formatMonthDay(date) {
  return date.toLocaleDateString(undefined, { month: "numeric", day: "numeric" });
}

function formatLabelTime(minutes) {
  const h24 = Math.floor(minutes / 60);
  const mins = minutes % 60;
  const h12 = ((h24 + 11) % 12) + 1;
  const suffix = h24 >= 12 ? "pm" : "am";
  if (mins === 0) {
    return `${h12} ${suffix}`;
  }
  return `${h12}:${String(mins).padStart(2, "0")} ${suffix}`;
}

function normalizeTimeToken(value) {
  return (value || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "")
    .replace(/a\.m\./g, "am")
    .replace(/p\.m\./g, "pm")
    .replace(/a\.m/g, "am")
    .replace(/p\.m/g, "pm");
}

function parseTimeToMinutes(value) {
  const token = normalizeTimeToken(value);
  const match = token.match(/^(\d{1,2})(?::(\d{2}))?(am|pm)$/i);
  if (!match) {
    return null;
  }

  let hour = Number(match[1]);
  const minute = Number(match[2] || 0);
  const meridiem = match[3].toLowerCase();

  if (hour < 1 || hour > 12 || minute < 0 || minute > 59) {
    return null;
  }

  if (meridiem === "pm" && hour !== 12) {
    hour += 12;
  }
  if (meridiem === "am" && hour === 12) {
    hour = 0;
  }

  return hour * 60 + minute;
}

function parseMinutesFrom24hText(value) {
  if (!value || !/^\d{2}:\d{2}$/.test(value)) {
    return null;
  }
  const [h, m] = value.split(":").map(Number);
  if (h < 0 || h > 23 || m < 0 || m > 59) {
    return null;
  }
  return h * 60 + m;
}

function parseWindowMinutes(summary) {
  const { open, close } = parseHoursFromSummary(summary);
  const closeMinutes = parseTimeToMinutes(close);
  if (closeMinutes === null) {
    return null;
  }

  let openMinutes = parseTimeToMinutes(open);
  const closeMeridiem = normalizeTimeToken(close).match(/(am|pm)$/)[1];
  if (openMinutes === null && /^\d{1,2}(?::\d{2})?$/.test(normalizeTimeToken(open))) {
    openMinutes = parseTimeToMinutes(`${open}${closeMeridiem}`);
    if (openMinutes !== null && openMinutes >= closeMinutes) {
      openMinutes = parseTimeToMinutes(`${open}${closeMeridiem === "pm" ? "am" : "pm"}`);
    }
  }

  return openMinutes === null ? null : { openMinutes, closeMinutes };
}

function formatOffsetTimestamp(date) {
  const pad = (value) => String(value).padStart(2, "0");
  const offset = -date.getTimezoneOffset();
  return `${toDateKey(date)}T${pad(date.getHours())}:${pad(date.getMinutes())}:00` +
    `${offset >= 0 ? "+" : "-"}${pad(Math.floor(Math.abs(offset) / 60))}:${pad(Math.abs(offset) % 60)}`;
}

// Like the website builders, all-day dates use the process timezone. The sync runs with TZ=America/New_York.
function buildOpenWindows(events, now = new Date()) {
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const rangeStart = addDays(today, -1);
  const rangeEnd = addDays(today, 7);
  rangeEnd.setHours(23, 59, 59, 999);
  const eventsByDate = new Map();
  const exceptionKeys = new Set();
  const occurrenceKey = (uid, date) => JSON.stringify([uid, toDateKey(date)]);
  for (const event of events) {
    const recurrenceDate = parseIcsDate(event.recurrenceId);
    if (event.uid && recurrenceDate) {
      exceptionKeys.add(occurrenceKey(event.uid, recurrenceDate));
    }
  }

  for (const event of events) {
    if (event.status === "CANCELLED" || !event.start || !event.end || isNoteEvent(event)) {
      continue;
    }
    for (const occurrence of getRecurringOccurrencesInRange(event, rangeStart, rangeEnd, now)) {
      if (occurrence.start < rangeStart || occurrence.start > rangeEnd ||
          (!event.recurrenceId && exceptionKeys.has(occurrenceKey(event.uid, occurrence.start)))) {
        continue;
      }
      const key = toDateKey(occurrence.start);
      const dayEvents = eventsByDate.get(key) || [];
      dayEvents.push(occurrence);
      eventsByDate.set(key, dayEvents);
    }
  }

  const windows = [];
  for (const [date, dayEvents] of eventsByDate) {
    const closed = dayEvents.some((event) => !event.synthetic && parseHoursFromSummary(event.summary).open === "Closed");
    const dayWindows = [];
    for (const event of dayEvents) {
      if (closed && event.synthetic) {
        continue;
      }
      const minutes = parseWindowMinutes(event.summary);
      if (!minutes) {
        continue;
      }
      const start = new Date(event.start);
      start.setHours(0, minutes.openMinutes, 0, 0);
      const end = new Date(event.start);
      end.setDate(end.getDate() + (minutes.closeMinutes <= minutes.openMinutes ? 1 : 0));
      end.setHours(0, minutes.closeMinutes, 0, 0);
      // Date setters can normalize nonexistent spring-forward times to the same instant.
      if (end <= start || end <= today) {
        continue;
      }
      dayWindows.push({ start, end });
    }
    dayWindows.sort((a, b) => a.start - b.start);
    const merged = [];
    for (const window of dayWindows) {
      const previous = merged.at(-1);
      if (previous && window.start <= previous.end) {
        if (window.end > previous.end) {
          previous.end = window.end;
        }
      } else {
        merged.push(window);
      }
    }
    windows.push(...merged.map(({ start, end }) => ({ date, start, end })));
  }

  windows.sort((a, b) => a.start - b.start);
  // RAMAnet accepts at most 64 windows; keep the nearest windows when the calendar is dense.
  if (windows.length > 64) {
    console.warn(`Open windows: publishing the earliest 64 of ${windows.length}; omitting ${windows.length - 64}.`);
  }
  return windows.slice(0, 64).map(({ date, start, end }) => ({
    date,
    start: formatOffsetTimestamp(start),
    end: formatOffsetTimestamp(end),
  }));
}

function parseSpecialHoursFromSummary(summary) {
  const text = (summary || "").trim();
  if (!text) {
    return { isClosed: true, openMinutes: null, closeMinutes: null };
  }

  if (/\bclosed\b/i.test(text)) {
    return { isClosed: true, openMinutes: null, closeMinutes: null };
  }

  const rangeRegex = /(\d{1,2}(?::\d{2})?\s*(?:a\.?m\.?|p\.?m\.?))\s*(?:-|–|to)\s*(\d{1,2}(?::\d{2})?\s*(?:a\.?m\.?|p\.?m\.?))/i;
  const rangeMatch = text.match(rangeRegex);

  if (!rangeMatch) {
    return { isClosed: true, openMinutes: null, closeMinutes: null };
  }

  const openMinutes = parseTimeToMinutes(rangeMatch[1]);
  const closeMinutes = parseTimeToMinutes(rangeMatch[2]);

  if (openMinutes === null || closeMinutes === null || closeMinutes <= openMinutes) {
    return { isClosed: true, openMinutes: null, closeMinutes: null };
  }

  return { isClosed: false, openMinutes, closeMinutes };
}

function choosePreferredSpecialCandidate(existing, candidate) {
  if (!existing) {
    return candidate;
  }

  if (Boolean(candidate.event.recurrenceId) !== Boolean(existing.event.recurrenceId)) {
    return candidate.event.recurrenceId ? candidate : existing;
  }

  return candidate.event.start.getTime() >= existing.event.start.getTime() ? candidate : existing;
}

function getOverlapMinutes(aStart, aEnd, bStart, bEnd) {
  const start = Math.max(aStart, bStart);
  const end = Math.min(aEnd, bEnd);
  return Math.max(0, end - start);
}

function classifyDifference(normal, actual) {
  if (!normal && actual && !actual.isClosed) {
    return "Bonus Hours";
  }

  if (!normal && (!actual || actual.isClosed)) {
    return null;
  }

  if (normal && (!actual || actual.isClosed)) {
    return "Limited Hours";
  }

  if (!normal || !actual || actual.isClosed) {
    return null;
  }

  const normalOpen = parseMinutesFrom24hText(normal.open);
  const normalClose = parseMinutesFrom24hText(normal.close);
  if (normalOpen === null || normalClose === null || normalClose <= normalOpen) {
    return null;
  }

  const normalDuration = normalClose - normalOpen;
  const actualDuration = actual.closeMinutes - actual.openMinutes;

  const overlap = getOverlapMinutes(normalOpen, normalClose, actual.openMinutes, actual.closeMinutes);
  const reduced = Math.max(0, normalDuration - overlap);
  const extra = Math.max(0, actualDuration - overlap);

  if (reduced === 0 && extra === 0) {
    return null;
  }

  if (extra > 0 && reduced === 0) {
    return "Bonus Hours";
  }

  if (reduced > 0 && extra === 0) {
    return "Limited Hours";
  }

  return actualDuration >= normalDuration ? "Bonus Hours" : "Limited Hours";
}

function getSpecialHoursWindow(now) {
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const end = new Date(today);
  end.setDate(today.getDate() + LOOKAHEAD_DAYS - 1);
  end.setHours(23, 59, 59, 999);

  return { today, end };
}

function buildSpecialRows(events, now = new Date()) {
  const { today, end } = getSpecialHoursWindow(now);
  const expandedEvents = events.flatMap((event) => getRecurringOccurrencesInRange(event, today, end, now));

  const futureEvents = expandedEvents
    .filter((event) => event.status !== "CANCELLED")
    .filter((event) => event.start && event.end)
    .filter((event) => event.start >= today && event.start <= end)
    .filter((event) => !isNoteEvent(event))
    .sort((a, b) => a.start - b.start);

  const eventsByDate = new Map();
  for (const event of futureEvents) {
    const key = toDateKey(event.start);
    const existing = eventsByDate.get(key) || [];
    existing.push(event);
    eventsByDate.set(key, existing);
  }

  const rows = [];

  for (let offset = 0; offset < LOOKAHEAD_DAYS; offset++) {
    const date = new Date(today);
    date.setDate(today.getDate() + offset);

    const weekday = date.getDay();
    const normal = NORMAL_HOURS_BY_WEEKDAY[weekday] || null;
    const dayEvents = eventsByDate.get(toDateKey(date)) || [];

    let preferredCandidate = null;
    for (const event of dayEvents) {
      const actual = parseSpecialHoursFromSummary(event.summary || "");
      const type = classifyDifference(normal, actual);
      if (!type) {
        continue;
      }
      preferredCandidate = choosePreferredSpecialCandidate(preferredCandidate, { event, actual, type });
    }

    if (!preferredCandidate) {
      continue;
    }

    const { actual, type } = preferredCandidate;
    let openText = "Closed";
    let closeText = "Closed";
    if (!actual.isClosed && actual.openMinutes !== null && actual.closeMinutes !== null) {
      openText = formatLabelTime(actual.openMinutes);
      closeText = formatLabelTime(actual.closeMinutes);
    }

    rows.push({
      type,
      date: formatMonthDay(date),
      open: openText,
      close: closeText,
      sortTime: date.getTime(),
    });
  }

  return rows.sort((a, b) => a.sortTime - b.sortTime).map((row) => ({
    type: row.type,
    date: row.date,
    open: row.open,
    close: row.close,
  }));
}

function buildSpecialNotes(events, now = new Date()) {
  const { today, end } = getSpecialHoursWindow(now);
  const expandedEvents = events.flatMap((event) => getRecurringOccurrencesInRange(event, today, end, now));

  return expandedEvents
    .filter((event) => event.status !== "CANCELLED")
    .filter((event) => event.start && event.end)
    .filter((event) => event.start >= today && event.start <= end)
    .map((event) => ({
      text: parseNoteFromSummary(event.summary),
      sortTime: event.start.getTime(),
    }))
    .filter((note) => note.text)
    .sort((a, b) => a.sortTime - b.sortTime)
    .map((note) => ({
      text: note.text,
    }));
}

async function main() {
  if (!ICS_URL) {
    throw new Error("Missing PRIVATE_ICS_URL environment variable.");
  }

  const response = await fetch(ICS_URL, { method: "GET" });
  if (!response.ok) {
    failedHttpStatus = response.status;
    throw new Error(`Failed to download ICS feed (${response.status})`);
  }

  const icsText = await response.text();
  const now = new Date();
  const websiteNow = new Date(now);
  websiteNow.setHours(0, 15, 0, 0);

  const calendarEvents = parseIcsEvents(icsText);
  const parsedEvents = calendarEvents
    .filter((event) => event.status !== "CANCELLED")
    .filter((event) => event.start && event.end);

  const resolvedEvents = parsedEvents
    .flatMap((event) => getDisplayEvents([event], websiteNow))
    .sort((a, b) => a.start - b.start);
  const standardHourEvents = resolvedEvents.filter((event) => !isNoteEvent(event));

  const hoursRows = buildSevenDayHours(standardHourEvents.slice(0, 120), websiteNow);
  const specialRows = buildSpecialRows(parsedEvents, websiteNow);
  const specialNotes = buildSpecialNotes(parsedEvents, websiteNow);
  const openWindows = buildOpenWindows(calendarEvents, now);

  const hoursPayload = {
    generatedAt: new Date().toISOString(),
    rows: hoursRows,
  };

  const specialPayload = {
    generatedAt: new Date().toISOString(),
    notes: specialNotes,
    rows: specialRows,
  };

  writeFileSync("data/hours.json", `${JSON.stringify(hoursPayload, null, 2)}\n`, "utf8");
  writeFileSync("data/special-hours.json", `${JSON.stringify(specialPayload, null, 2)}\n`, "utf8");
  writeFileSync("data/open-windows.json", `${JSON.stringify({
    generatedAt: now.toISOString(),
    timeZone: "America/New_York",
    windows: openWindows,
  }, null, 2)}\n`, "utf8");

  console.log(
    `Generated ${hoursRows.length} standard-hour rows, ${specialRows.length} special-hour rows, ${specialNotes.length} special-hour notes, and ${openWindows.length} open windows.`
  );
}

export {
  buildOpenWindows,
  buildSevenDayHours,
  buildSpecialNotes,
  buildSpecialRows,
  getNextRecurringOccurrence,
  getRecurringOccurrencesInRange,
  parseIcsDate,
  parseIcsEvents,
  parseRRule,
  toDateKey,
};

const isEntrypoint = process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1]);

if (isEntrypoint) {
  main().catch(() => {
    console.error(failedHttpStatus === null
      ? "Hours data sync failed."
      : `Hours data sync failed (HTTP ${failedHttpStatus}).`);
    process.exitCode = 1;
  });
}
