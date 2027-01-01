import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { generateAt } from "./generator-helpers.mjs";

const script = fileURLToPath(new URL("../remind-listing-hours.mjs", import.meta.url));
const preload = new URL("./fixtures/fake-chat.mjs", import.meta.url).href;
const webhookUrl = "https://chat.googleapis.com/v1/spaces/fake/messages?token=fake-webhook-secret";
const now = "2027-01-14T15:15:00Z";
const closed = (date) => ({ date, closed: true });
const open = (date, start = "12:00", end = "19:30") => ({ date, closed: false, open: start, close: end });
const exampleDays = [closed("2027-01-15"), closed("2027-01-16"), closed("2027-01-17"), open("2027-01-22")];
const links = "<https://business.google.com/locations|Open Google> | <https://business.apple.com|Open Apple>";

function runReminder(cwd, { clock = now, event = "schedule", webhook = webhookUrl,
  responseStatus = 200, status = 0 } = {}) {
  const callsFile = join(cwd, "chat-calls.jsonl");
  writeFileSync(callsFile, "");
  writeFileSync(join(cwd, "chat-fixture.json"), JSON.stringify({ now: clock, responseStatus }));
  const env = { ...process.env, NODE_OPTIONS: "", TZ: "UTC", GITHUB_EVENT_NAME: event };
  if (webhook === null) delete env.GOOGLE_CHAT_HOURS_WEBHOOK_URL;
  else env.GOOGLE_CHAT_HOURS_WEBHOOK_URL = webhook;
  const result = spawnSync(process.execPath, ["--import", preload, script], {
    cwd, encoding: "utf8", timeout: 20_000, env,
  });
  assert.ifError(result.error);
  const output = result.stdout + result.stderr;
  assert.doesNotMatch(output, /fake-webhook-secret|private calendar title|https:\/\/chat\.googleapis\.com/);
  assert.equal(result.status, status, output);
  const calls = readFileSync(callsFile, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
  return { calls, stdout: result.stdout.trim(), stderr: result.stderr.trim() };
}

function sandbox(t) {
  const cwd = mkdtempSync(join(tmpdir(), "listing-reminder-test-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, "data"));
  const toldFile = join(cwd, "data", "listing-hours-told.json");
  return {
    run: (options) => runReminder(cwd, options),
    calendar(days, { from = "2027-01-10", through = "2027-02-23", needsAttention = [] } = {}) {
      writeFileSync(join(cwd, "data", "map-hours.json"), JSON.stringify({
        timeZone: "America/New_York", from, through, days, needsAttention, title: "private calendar title",
      }));
    },
    told(days) {
      writeFileSync(toldFile, JSON.stringify({ checkedOn: "2027-01-12", days }));
    },
    readTold: () => readFileSync(toldFile, "utf8"),
    stampTold() {
      utimesSync(toldFile, 0, 0);
      return statSync(toldFile).mtimeMs;
    },
    toldTime: () => statSync(toldFile).mtimeMs,
  };
}

test("listing reminder CLI sends the exact example in one Chat request", (t) => {
  const { calendar, told, run, readTold } = sandbox(t);
  calendar([...exampleDays].reverse().map((day) => ({ ...day, title: "private calendar title" })));
  told([open("2027-02-01")]);
  const { calls } = run();
  assert.deepEqual(calls, [{
    url: webhookUrl, method: "POST", redirect: "manual", timeout: 10_000,
    headers: { "Content-Type": "application/json" },
    body: { text: [
      "*Hours to update on Google and Apple Maps*",
      "",
      "*Warning: Google Maps does not match the current calendar schedule*",
      "• Fri Jan 15 to Sun Jan 17: Closed",
      "• Fri Jan 22: 12 pm to 7:30 pm",
      "",
      "*Back to normal, remove the special hours:*",
      "• Mon Feb 1",
      "",
      links,
    ].join("\n") },
  }]);
  assert.deepEqual(JSON.parse(readTold()), { checkedOn: "2027-01-14", days: exampleDays });
});

test("a first run announces all current specials and an identical run leaves the record untouched", (t) => {
  const { calendar, run, readTold, stampTold, toldTime } = sandbox(t);
  calendar([closed("2027-01-13"), ...exampleDays]);
  const { calls } = run();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.text, [
    "*Hours to update on Google and Apple Maps*",
    "*Warning: Google Maps does not match the current calendar schedule*\n• Fri Jan 15 to Sun Jan 17: Closed\n• Fri Jan 22: 12 pm to 7:30 pm",
    links,
  ].join("\n\n"));
  const original = readTold();
  const originalTime = stampTold();
  assert.deepEqual(run({ clock: "2027-01-15T15:15:00Z" }).calls, []);
  assert.equal(readTold(), original);
  assert.equal(toldTime(), originalTime);
});

test("edited hours and removed dates appear once under their own headings", (t) => {
  const { calendar, told, run, readTold } = sandbox(t);
  const dates = ["2027-01-20", "2027-01-21", "2027-01-22", "2027-01-23", "2027-01-24"];
  told(dates.map((date) => open(date)));
  const changed = [open(dates[0], "10:05"), open(dates[1], "10:05"), open(dates[2], "11:00")];
  calendar(changed);
  const { calls } = run();
  assert.equal(calls.length, 1);
  assert.match(calls[0].body.text, /\*Warning: Google Maps does not match the current calendar schedule\*\n• Wed Jan 20 to Thu Jan 21: 10:05 am to 7:30 pm\n• Fri Jan 22: 11 am to 7:30 pm/);
  assert.match(calls[0].body.text, /\*Back to normal, remove the special hours:\*\n• Sat Jan 23 to Sun Jan 24\n\n/);
  assert.deepEqual(JSON.parse(readTold()).days, changed);
  assert.deepEqual(run().calls, []);

  calendar([]);
  const removal = run().calls[0].body.text;
  assert.doesNotMatch(removal, /Warning: Google Maps does not match the current calendar schedule/);
  assert.match(removal, /• Wed Jan 20 to Fri Jan 22/);
  assert.deepEqual(run().calls, []);
});

test("passed and out-of-range dates are ignored and unreadable hours are held", (t) => {
  const { calendar, told, run, readTold } = sandbox(t);
  const held = closed("2027-01-15");
  const beyond = closed("2027-02-24");
  told([closed("2027-01-13"), held, beyond]);
  const original = readTold();
  calendar([], { needsAttention: [held.date] });
  assert.deepEqual(run().calls, []);
  assert.equal(readTold(), original);

  const added = closed("2027-01-16");
  calendar([added], { needsAttention: [held.date] });
  const { calls } = run();
  assert.equal(calls.length, 1);
  assert.match(calls[0].body.text, /• Sat Jan 16: Closed/);
  assert.doesNotMatch(calls[0].body.text, /Jan 15|Feb 24|Back to normal/);
  assert.deepEqual(JSON.parse(readTold()).days, [held, added, beyond]);
});

test("readable hours on a date with an unreadable entry carry a warning and repairing it posts the new hours", (t) => {
  const { calendar, told, run } = sandbox(t);
  const date = "2027-01-19";
  told([open(date, "12:00", "16:00")]);
  calendar([open(date, "12:00", "20:00"), open("2027-01-20", "12:00", "20:00")], { needsAttention: [date] });
  const { calls } = run();
  assert.equal(calls.length, 1);
  assert.ok(calls[0].body.text.includes([
    "*Warning: Google Maps does not match the current calendar schedule*",
    "• Tue Jan 19: 12 pm to 8 pm (check the calendar first: another entry that day can't be read)",
    "• Wed Jan 20: 12 pm to 8 pm",
    "",
  ].join("\n")));
  assert.deepEqual(run().calls, []);

  calendar([open(date, "12:00", "17:00"), open("2027-01-20", "12:00", "20:00")]);
  assert.match(run().calls[0].body.text, /\*Warning: Google Maps does not match the current calendar schedule\*\n• Tue Jan 19: 12 pm to 5 pm\n\n/);
});

for (const { season, date, watch, start, morning, late } of [
  { season: "winter", date: "2027-01-14", watch: "05:15", start: "13:00", morning: "13:15", late: "01:00" },
  { season: "summer", date: "2027-07-14", watch: "04:15", start: "12:00", morning: "12:15", late: "00:00" },
]) {
  test(`the Eastern posting window and manual override work in ${season}`, (t) => {
    const { calendar, run, readTold } = sandbox(t);
    const nextDate = date.replace(/14$/, "15");
    calendar([closed(date)], { from: date, through: nextDate });
    const at = (time, day = date) => `${day}T${time}:00Z`;
    assert.deepEqual(run({ clock: at(watch) }).calls, []);
    assert.throws(readTold, { code: "ENOENT" });
    assert.equal(run({ clock: at(morning) }).calls.length, 1);
    calendar([open(date)], { from: date, through: nextDate });
    assert.deepEqual(run({ clock: at(late, nextDate) }).calls, []);
    assert.equal(run({ clock: at(watch), event: "workflow_dispatch" }).calls.length, 1);
    calendar([closed(date)], { from: date, through: nextDate });
    assert.equal(run({ clock: at(start) }).calls.length, 1);
  });
}

for (const responseStatus of [500, 307, "timeout"]) {
  test(`Chat ${responseStatus} leaves the record untouched and the next run retries the same message`, (t) => {
    const { calendar, told, run, readTold } = sandbox(t);
    told([open("2027-01-15")]);
    calendar([closed("2027-01-15")]);
    const original = readTold();
    const failed = run({ responseStatus, status: 1 });
    assert.equal(failed.calls.length, 1);
    assert.equal(failed.stderr, typeof responseStatus === "number"
      ? `Listing reminder post failed (HTTP ${responseStatus}).` : "Listing reminder post failed.");
    assert.equal(readTold(), original);
    assert.deepEqual(run().calls, failed.calls);
    assert.notEqual(readTold(), original);
    assert.deepEqual(run().calls, []);
  });
}

test("no webhook succeeds and invalid endpoints make no request", (t) => {
  const { run, readTold } = sandbox(t);
  assert.deepEqual(run({ webhook: null }), {
    calls: [], stdout: "Listing reminder off: no webhook set.", stderr: "",
  });
  for (const webhook of [
    "https://chat.googleapis.com.fake.invalid/?token=fake-webhook-secret",
    webhookUrl.replace("https:", "http:"),
    webhookUrl.replace("chat.googleapis.com", "chat.googleapis.com:8443"),
  ]) {
    assert.deepEqual(run({ webhook, status: 1 }), {
      calls: [], stdout: "", stderr: "Listing reminder webhook is invalid.",
    });
  }
  assert.throws(readTold, { code: "ENOENT" });
});

test("a failed reminder leaves the website generator's published data intact", () => {
  const calendar = [
    "BEGIN:VCALENDAR", "VERSION:2.0", "BEGIN:VEVENT", "UID:fake-closure",
    "DTSTART;VALUE=DATE:20270115", "DTEND;VALUE=DATE:20270116",
    "SUMMARY:Closed, private calendar title", "END:VEVENT", "END:VCALENDAR",
  ].join("\n");
  generateAt(now, (read, result, cwd) => {
    const files = ["hours", "special-hours", "open-windows", "map-hours"];
    const before = files.map(read);
    const failed = runReminder(cwd, { responseStatus: 500, status: 1 });
    assert.equal(failed.calls.length, 1);
    assert.deepEqual(files.map(read), before);
    assert.throws(() => read("listing-hours-told"), { code: "ENOENT" });
  }, { calendar });
});
