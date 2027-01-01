import {
  HoursDataError, pendingDates, readCalendar, readHoursRecord, saveHoursRecord, TIME_ZONE, todayInEasternTime,
} from "./listing-hours-data.mjs";

const TOLD_FILE = "data/listing-hours-told.json";
const DAY_MS = 86_400_000;
const easternHour = new Intl.DateTimeFormat("en-US", { timeZone: TIME_ZONE, hour: "numeric", hourCycle: "h23" });
const dateLabel = new Intl.DateTimeFormat("en-US", {
  timeZone: "UTC", weekday: "short", month: "short", day: "numeric",
});

class ListingReminderError extends Error {}

function parseWebhook(value) {
  const url = URL.canParse(value) ? new URL(value) : null;
  if (url?.protocol !== "https:" || url.hostname !== "chat.googleapis.com" ||
      url.port || url.username || url.password) {
    throw new ListingReminderError("Listing reminder webhook is invalid.");
  }
  return url;
}

function formatTime(time) {
  const [hour, minutes] = time.split(":");
  const hours = Number(hour);
  return `${hours % 12 || 12}${minutes === "00" ? "" : `:${minutes}`} ${hours < 12 ? "am" : "pm"}`;
}

function formatDate(date) {
  return dateLabel.format(new Date(date)).replace(",", "");
}

function groupDates(entries) {
  const groups = [];
  for (const { date, hours } of entries) {
    const previous = groups.at(-1);
    if (previous && previous.hours === hours && Date.parse(date) === Date.parse(previous.end) + DAY_MS) {
      previous.end = date;
    } else {
      groups.push({ start: date, end: date, hours });
    }
  }
  return groups.map(({ start, end, hours }) => {
    const dates = start === end ? formatDate(start) : `${formatDate(start)} to ${formatDate(end)}`;
    return `• ${dates}${hours ? `: ${hours}` : ""}`;
  });
}

function formatMessage(pending, { days, needsAttention }) {
  const special = [];
  const normal = [];
  for (const date of pending) {
    const day = days.get(date);
    if (day) {
      const hours = day.closed ? "Closed" : `${formatTime(day.open)} to ${formatTime(day.close)}`;
      // These hours may come from a repeating entry under the one that can't be read.
      const warning = needsAttention.has(date) ? " (check the calendar first: another entry that day can't be read)" : "";
      special.push({ date, hours: hours + warning });
    } else {
      normal.push({ date });
    }
  }
  const sections = ["*Hours to update on Google and Apple Maps*"];
  if (special.length) sections.push(["*Warning: Google Maps does not match the current calendar schedule*", ...groupDates(special)].join("\n"));
  if (normal.length) sections.push(["*Back to normal, remove the special hours:*", ...groupDates(normal)].join("\n"));
  sections.push("<https://business.google.com/locations|Open Google> | <https://business.apple.com|Open Apple>");
  return sections.join("\n\n");
}

async function postReminder(webhook, text) {
  const response = await fetch(webhook, {
    method: "POST",
    redirect: "manual",
    signal: AbortSignal.timeout(10_000),
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text }),
  }).catch(() => null);
  if (!response) throw new ListingReminderError("Listing reminder post failed.");
  await response.body?.cancel().catch(() => {});
  if (!response.ok) throw new ListingReminderError(`Listing reminder post failed (HTTP ${response.status}).`);
}

async function main() {
  const secret = process.env.GOOGLE_CHAT_HOURS_WEBHOOK_URL?.trim();
  if (!secret) {
    console.log("Listing reminder off: no webhook set.");
    return;
  }
  const webhook = parseWebhook(secret);
  const now = new Date();
  const hour = Number(easternHour.format(now));
  if (process.env.GITHUB_EVENT_NAME !== "workflow_dispatch" && (hour < 8 || hour >= 20)) return;

  const today = todayInEasternTime(now);
  const calendar = readCalendar(today);
  const { days: told } = readHoursRecord(TOLD_FILE, today, "Listing hours state is invalid.");
  const pending = pendingDates(today, calendar, told);
  if (!pending.length) return;

  await postReminder(webhook, formatMessage(pending, calendar));
  saveHoursRecord(TOLD_FILE, today, calendar, told);
}

main().catch((error) => {
  console.error(error instanceof HoursDataError || error instanceof ListingReminderError
    ? error.message : "Listing reminder failed.");
  process.exitCode = 1;
});
