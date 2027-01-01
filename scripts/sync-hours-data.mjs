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
    } else if (fieldName === "EXDATE") {
      current.exdates ??= [];
      current.exdates.push(...value.split(","));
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

function getRecurringOccurrencesInRange(event, rangeStart, rangeEnd, now = new Date()) {
  if (!event.rrule || !event.start || !event.end) {
    return [event];
  }

  const rrule = parseRRule(event.rrule);
  const freq = (rrule.FREQ || "").toUpperCase();
  const interval = Math.max(1, Number(rrule.INTERVAL || 1));
  const until = parseIcsDate(rrule.UNTIL || "");
  const parsedCount = Number(rrule.COUNT);
  const count = /^\d+$/.test(rrule.COUNT || "") && Number.isSafeInteger(parsedCount) ? parsedCount : null;
  const durationMs = event.end.getTime() - event.start.getTime();

  if (durationMs <= 0 || rangeEnd.getTime() < rangeStart.getTime()) {
    return [];
  }

  // Callers apply their own recurrence exclusions after expansion.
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
    let occurrenceIndex = 0;
    let startDate = new Date(event.start);
    if (startDate < rangeStart) {
      const diffDays = calendarDayNumber(rangeStart) - calendarDayNumber(startDate);
      occurrenceIndex = Math.max(0, Math.ceil(diffDays / interval));
      startDate = addDays(startDate, occurrenceIndex * interval);
      while (startDate < rangeStart) {
        startDate = addDays(startDate, interval);
        occurrenceIndex++;
      }
    }

    while (startDate <= rangeEnd && isWithinUntil(startDate) &&
        (count === null || occurrenceIndex < count)) {
      if (isWithinRange(startDate)) {
        occurrences.push(makeSyntheticOccurrence(event, new Date(startDate), durationMs));
      }
      startDate = addDays(startDate, interval);
      occurrenceIndex++;
    }

    return occurrences;
  }

  if (freq === "WEEKLY") {
    const byDayMap = { SU: 0, MO: 1, TU: 2, WE: 3, TH: 4, FR: 5, SA: 6 };
    const byDays = (rrule.BYDAY || "")
      .split(",")
      .map((value) => byDayMap[value])
      .filter((value) => value !== undefined);

    const allowedDays = [...new Set(byDays.length ? byDays : [event.start.getDay()])].sort((a, b) => a - b);
    const originWeek = startOfWeek(event.start);
    const searchStart = new Date(rangeStart.getFullYear(), rangeStart.getMonth(), rangeStart.getDate());
    const occurrences = [];
    let occurrenceIndex = 0;

    for (let week = new Date(originWeek); week < rangeStart; week = addDays(week, 7 * interval)) {
      for (const day of allowedDays) {
        const priorStart = addDays(week, day);
        priorStart.setHours(event.start.getHours(), event.start.getMinutes(),
          event.start.getSeconds(), event.start.getMilliseconds());
        if (priorStart >= event.start && priorStart < rangeStart) occurrenceIndex++;
      }
    }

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

      if (occurrenceStart < event.start) {
        continue;
      }

      if (!isWithinUntil(occurrenceStart)) {
        break;
      }

      if (occurrenceStart < rangeStart) {
        continue;
      }
      if (count !== null && occurrenceIndex >= count) {
        break;
      }
      occurrences.push(makeSyntheticOccurrence(event, occurrenceStart, durationMs));
      occurrenceIndex++;
    }

    return occurrences;
  }

  return [event];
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
  return parseRangeMinutes(open, close);
}

function parseRangeMinutes(open, close) {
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

function readHoursTitle(summary) {
  const text = (summary || "").trim();
  if (/^NOTE:/i.test(text)) {
    return { note: parseNoteFromSummary(text) };
  }
  if (/^(?:private\s+)?event\b/i.test(text)) {
    return { needsAttention: /\bclosed\b/i.test(text) };
  }
  if (/\bclosed\b/i.test(text)) {
    return { actual: { isClosed: true } };
  }

  if (/^(?:open|exhibit|hours|bonus hours|limited hours|special hours)\b/i.test(text)) {
    const range = text.match(/(?<!\w)(?<!\d:)(\d{1,2}(?::\d{2})?\s*(?:[ap]\.?m\.?)?)\s*(?:-|–|to)\s*(\d{1,2}(?::\d{2})?\s*[ap]\.?m\.?)(?![\w:]|\.\d)/i);
    const minutes = range && parseRangeMinutes(range[1], range[2]);
    if (minutes && minutes.closeMinutes > minutes.openMinutes) {
      return { actual: { isClosed: false, ...minutes } };
    }
    return { needsAttention: true };
  }

  return { needsAttention: /\b(?:open|exhibit)\b/i.test(text) && !/\bevent\b/i.test(text) };
}

function choosePreferredSpecialCandidate(existing, candidate) {
  if (!existing) {
    return candidate;
  }

  const candidateRepeats = Boolean(candidate.event.rrule) && !candidate.event.recurrenceId;
  const existingRepeats = Boolean(existing.event.rrule) && !existing.event.recurrenceId;
  if (candidateRepeats !== existingRepeats) {
    return candidateRepeats ? existing : candidate;
  }

  if (!candidateRepeats && candidate.spanDays !== existing.spanDays) {
    return candidate.spanDays < existing.spanDays ? candidate : existing;
  }

  const candidateDiffers = Boolean(candidate.type);
  const existingDiffers = Boolean(existing.type);
  if (candidateDiffers !== existingDiffers) {
    return candidateDiffers ? candidate : existing;
  }

  if (candidateRepeats && candidateDiffers && candidate.spanDays !== existing.spanDays) {
    return candidate.spanDays < existing.spanDays ? candidate : existing;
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

function getWebsiteOccurrences(events, today, end) {
  const replacedOccurrences = new Map();
  for (const event of events) {
    const originalStart = parseIcsDate(event.recurrenceId);
    if (event.uid && originalStart) {
      const starts = replacedOccurrences.get(event.uid) || new Set();
      starts.add(originalStart.getTime());
      replacedOccurrences.set(event.uid, starts);
    }
  }

  const occurrences = [];
  for (const event of events) {
    if (event.status === "CANCELLED" || !event.start || !event.end) {
      continue;
    }

    const excludedStarts = new Set((event.exdates || []).map((value) => parseIcsDate(value)?.getTime()));
    const spanDays = event.isAllDay
      ? calendarDayNumber(event.end) - calendarDayNumber(event.start)
      : 0;
    const searchStart = event.isAllDay && spanDays > 1 ? addDays(today, 1 - spanDays) : today;
    for (const occurrence of getRecurringOccurrencesInRange(event, searchStart, end)) {
      if (event.isAllDay
        ? occurrence.end <= today || occurrence.start > end
        : occurrence.start < today || occurrence.start > end) {
        continue;
      }
      const start = occurrence.start.getTime();
      // An override can appear on another day, or represent a cancellation without endpoints.
      if (excludedStarts.has(start) ||
          (!event.recurrenceId && replacedOccurrences.get(event.uid)?.has(start))) {
        continue;
      }
      occurrences.push(occurrence);
    }
  }

  return occurrences.sort((a, b) => a.start - b.start);
}

function formatWebsiteHours(actual) {
  return actual.isClosed
    ? { open: "Closed", close: "Closed" }
    : { open: formatLabelTime(actual.openMinutes), close: formatLabelTime(actual.closeMinutes) };
}

function formatMapTime(minutes) {
  const pad = (value) => String(value).padStart(2, "0");
  return `${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`;
}

function buildWebsiteHours(events, now) {
  const { today, end } = getSpecialHoursWindow(now);
  const eventsByDate = new Map();
  const specialNotes = [];
  for (const event of getWebsiteOccurrences(events, today, end)) {
    const title = readHoursTitle(event.summary);
    if (title.note) {
      specialNotes.push({ text: title.note });
    }
    if (title.actual || title.needsAttention) {
      const spanDays = event.isAllDay
        ? Math.max(1, calendarDayNumber(event.end) - calendarDayNumber(event.start))
        : 1;
      const firstDate = event.isAllDay && event.start < today ? today : event.start;
      for (let date = new Date(firstDate); date <= end && (!event.isAllDay || date < event.end); date = addDays(date, 1)) {
        const key = toDateKey(date);
        const dayEvents = eventsByDate.get(key) || [];
        dayEvents.push({ event, spanDays, ...title });
        eventsByDate.set(key, dayEvents);
        if (!event.isAllDay) break;
      }
    }
  }

  const hoursRows = [];
  const specialRows = [];
  const days = [];
  const needsAttention = [];
  let hasHours = false;

  for (let offset = 0; offset < LOOKAHEAD_DAYS; offset++) {
    const date = addDays(today, offset);
    const key = toDateKey(date);
    const normal = NORMAL_HOURS_BY_WEEKDAY[date.getDay()];
    let preferred = null;
    let hasDayHours = false;
    let malformed = false;

    for (const { event, spanDays, actual, needsAttention: malformedTitle } of eventsByDate.get(key) || []) {
      malformed ||= Boolean(malformedTitle);
      if (!actual) {
        continue;
      }
      hasDayHours = true;
      const type = classifyDifference(normal, actual);
      const candidate = { event, spanDays, actual, type };
      preferred = choosePreferredSpecialCandidate(preferred, candidate);
    }

    hasHours ||= hasDayHours;
    if (malformed || (normal && !hasDayHours)) {
      needsAttention.push(key);
    }

    const actual = preferred?.actual || (normal
      ? { isClosed: false, openMinutes: parseMinutesFrom24hText(normal.open), closeMinutes: parseMinutesFrom24hText(normal.close) }
      : { isClosed: true });
    const hours = formatWebsiteHours(actual);

    if (offset < 7) {
      hoursRows.push({ day: offset === 0 ? "Today" : formatDayLabel(date), ...hours });
    }
    if (preferred?.type) {
      specialRows.push({ type: preferred.type, date: formatMonthDay(date), ...hours });
      days.push(actual.isClosed
        ? { date: key, closed: true }
        : { date: key, closed: false, open: formatMapTime(actual.openMinutes), close: formatMapTime(actual.closeMinutes) });
    }
  }

  return {
    hoursRows, specialRows, specialNotes, hasHours,
    mapHours: { from: toDateKey(today), through: toDateKey(end), days, needsAttention },
  };
}

function buildSevenDayHours(events, now = new Date()) {
  return buildWebsiteHours(events, now).hoursRows;
}

function buildSpecialRows(events, now = new Date()) {
  return buildWebsiteHours(events, now).specialRows;
}

function buildSpecialNotes(events, now = new Date()) {
  return buildWebsiteHours(events, now).specialNotes;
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
  const completeCalendar = icsText.trim();
  if (!completeCalendar.startsWith("BEGIN:VCALENDAR") || !completeCalendar.endsWith("END:VCALENDAR")) {
    console.error("Hours data sync failed. Calendar feed is incomplete.");
    process.exitCode = 1;
    return;
  }
  const now = new Date();
  const calendarEvents = parseIcsEvents(icsText);
  const { hoursRows, specialRows, specialNotes, mapHours, hasHours } = buildWebsiteHours(calendarEvents, now);
  if (!hasHours) {
    console.error("Hours data sync failed. No recognized hours or closures in the 45-day window.");
    process.exitCode = 1;
    return;
  }

  const openWindows = buildOpenWindows(calendarEvents, now);
  const generatedAt = now.toISOString();
  const hoursPayload = { generatedAt, rows: hoursRows };
  const specialPayload = { generatedAt, notes: specialNotes, rows: specialRows };
  const mapPayload = { generatedAt, timeZone: "America/New_York", ...mapHours };

  writeFileSync("data/hours.json", `${JSON.stringify(hoursPayload, null, 2)}\n`, "utf8");
  writeFileSync("data/special-hours.json", `${JSON.stringify(specialPayload, null, 2)}\n`, "utf8");
  writeFileSync("data/map-hours.json", `${JSON.stringify(mapPayload, null, 2)}\n`, "utf8");
  writeFileSync("data/open-windows.json", `${JSON.stringify({
    generatedAt,
    timeZone: "America/New_York",
    windows: openWindows,
  }, null, 2)}\n`, "utf8");

  console.log(
    `Generated ${hoursRows.length} standard-hour rows, ${specialRows.length} special-hour rows, ${specialNotes.length} special-hour notes, and ${openWindows.length} open windows.`
  );
}

export {
  NORMAL_HOURS_BY_WEEKDAY,
  buildOpenWindows,
  buildSevenDayHours,
  buildSpecialNotes,
  buildSpecialRows,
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
