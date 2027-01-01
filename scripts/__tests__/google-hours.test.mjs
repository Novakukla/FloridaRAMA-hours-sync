import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { generateAt } from "./generator-helpers.mjs";

const script = fileURLToPath(new URL("../sync-google-hours.mjs", import.meta.url));
const preload = new URL("./fixtures/fake-google.mjs", import.meta.url).href;
const today = "2026-12-31";
const yesterday = "2026-12-30";
const now = "2026-12-31T05:15:00.000Z";
const jan = (day) => `2027-01-${String(day).padStart(2, "0")}`;
const date = (key) => {
  const [year, month, day] = key.split("-").map(Number);
  return { year, month, day };
};
const openDay = (date, open = "13:00", close = "20:00") => ({ date, closed: false, open, close });
const closedDay = (date) => ({ date, closed: true });
const openPeriod = (key, open = 13, close = 20) => ({
  startDate: date(key), openTime: { hours: open }, closeTime: { hours: close },
});
const closedPeriod = (key) => ({ startDate: date(key), closed: true });
const weekdayHours = ["SUNDAY", "MONDAY", "THURSDAY", "FRIDAY", "SATURDAY"].map((day) => ({
  openDay: day, closeDay: day, openTime: { hours: ["SUNDAY", "SATURDAY"].includes(day) ? 10 : 12 },
  closeTime: { hours: 20 },
}));
const listing = (periods = [], regular = weekdayHours) => ({
  name: "locations/fake-location-id", title: "private calendar title",
  regularHours: { periods: regular }, specialHours: { specialHourPeriods: periods },
});
const method = (call) => call.query.validateOnly ? "VALIDATE" : call.method;
const fullFlow = ["POST", "GET", "VALIDATE", "GET", "PATCH", "GET"];

function sandbox(t) {
  const cwd = mkdtempSync(join(tmpdir(), "google-hours-test-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, "data"));
  const mapFile = join(cwd, "data", "map-hours.json");
  const sentFile = join(cwd, "data", "google-hours-sent.json");
  const callsFile = join(cwd, "google-calls.jsonl");
  const save = (path, data) => writeFileSync(path, `${JSON.stringify(data)}\n`);
  return {
    copyMap: (contents) => writeFileSync(mapFile, contents),
    sent: (data) => save(sentFile, data),
    readSent: () => readFileSync(sentFile, "utf8"),
    run({ mode = "live", event = "schedule", days = [], needsAttention = [], from = today, through = jan(31),
      clock = now, google = listing(), responses = [], status = 0, config = {}, writeMap = true } = {}) {
      if (writeMap) save(mapFile, { timeZone: "America/New_York", from, through, days, needsAttention,
        title: "private calendar title" });
      const before = writeMap ? readFileSync(mapFile, "utf8") : null;
      save(join(cwd, "google-fixture.json"), { now: clock, listing: google, responses });
      writeFileSync(callsFile, "");
      const env = { ...process.env, NODE_OPTIONS: "", TZ: "UTC", GITHUB_EVENT_NAME: event,
        GOOGLE_HOURS_CLIENT_ID: "fake-client-id", GOOGLE_HOURS_CLIENT_SECRET: "fake-client-secret",
        GOOGLE_HOURS_REFRESH_TOKEN: "fake-refresh-token", GOOGLE_HOURS_LOCATION: "locations/fake-location-id", ...config };
      if (mode === null) delete env.GOOGLE_HOURS_MODE;
      else env.GOOGLE_HOURS_MODE = mode;
      const result = spawnSync(process.execPath, ["--import", preload, script], {
        cwd, encoding: "utf8", timeout: 15_000, env,
      });
      assert.ifError(result.error);
      const output = result.stdout + result.stderr;
      assert.doesNotMatch(output, /fake-(?:client-id|client-secret|refresh-token|access-token|location-id|account-id)|private calendar title/);
      assert.equal(result.status, status, output);
      if (writeMap) assert.equal(readFileSync(mapFile, "utf8"), before);
      assert.ok(readdirSync(join(cwd, "data")).every((name) => ["map-hours.json", "google-hours-sent.json"].includes(name)));
      const calls = readFileSync(callsFile, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
      return { calls, methods: calls.map(method), ...result };
    },
  };
}

test("the generated calendar feed works on the first check and live runs with no sent file", (t) => {
  const { run, copyMap, readSent } = sandbox(t);
  const calendar = [
    "BEGIN:VCALENDAR", "VERSION:2.0", "BEGIN:VEVENT", "UID:fake-closure",
    "DTSTART;VALUE=DATE:20270101", "DTEND;VALUE=DATE:20270102",
    "SUMMARY:Closed, private calendar title", "END:VEVENT", "END:VCALENDAR",
  ].join("\n");
  generateAt(now, (read) => copyMap(read("map-hours")), { calendar });
  const preview = run({ writeMap: false, mode: "check", event: "workflow_dispatch" });
  assert.deepEqual(preview.methods, ["POST", "GET", "VALIDATE"]);
  assert.match(preview.stdout, /Add 2027-01-01/);
  assert.throws(readSent, { code: "ENOENT" });
  assert.deepEqual(run({ writeMap: false }).methods, fullFlow);
  assert.deepEqual(JSON.parse(readSent()), { checkedOn: today, days: [closedDay(jan(1))] });
  assert.deepEqual(run({ writeMap: false }).methods, []);
});

test("live CLI sends one full merged list and persists only the calendar changes", (t) => {
  const { run, sent, readSent } = sandbox(t);
  const days = [closedDay(jan(1)), openDay(jan(2), "14:00"), openDay(jan(4), "00:00")];
  sent({ checkedOn: today, days: [openDay(jan(2)), closedDay(jan(3)), days[2], closedDay(yesterday)] });
  const overnight = { ...openPeriod(jan(6), 21, 0), endDate: date(jan(7)) };
  const google = listing([
    openPeriod(jan(2), 8, 10), openPeriod(jan(2), 12, 20), closedPeriod(jan(3)),
    openPeriod(jan(4), 0, 19), closedPeriod(jan(5)), overnight,
    closedPeriod("2027-02-02"), closedPeriod(yesterday),
  ]);
  const { calls, methods } = run({ days, google });
  assert.deepEqual(methods, fullFlow);
  const periods = calls[4].body.specialHours.specialHourPeriods;
  assert.deepEqual(periods.map(({ startDate }) => startDate), [1, 2, 4, 5, 6].map((day) => date(jan(day)))
    .concat(date("2027-02-02")));
  assert.deepEqual(periods[0], closedPeriod(jan(1)));
  assert.deepEqual(periods[1].openTime, { hours: 14, minutes: 0 });
  assert.equal(periods[2].closeTime.hours, 19);
  assert.deepEqual(periods[3], closedPeriod(jan(5)));
  assert.deepEqual(periods[4], { ...overnight, openTime: { hours: 21, minutes: 0 }, closeTime: { hours: 0, minutes: 0 } });
  assert.deepEqual(calls[2].body, calls[4].body);
  assert.deepEqual(JSON.parse(readSent()), { checkedOn: today, days });
  assert.deepEqual(run({ days, google }).methods, []);
});

test("a daily check leaves manual and Google changes alone until the calendar changes", (t) => {
  const { run, sent, readSent } = sandbox(t);
  const old = openDay(jan(1));
  sent({ checkedOn: yesterday, days: [old] });
  const google = listing([closedPeriod(jan(1)), closedPeriod(yesterday)]);
  assert.deepEqual(run({ days: [old], google }).methods, ["POST", "GET"]);
  assert.deepEqual(JSON.parse(readSent()), { checkedOn: today, days: [old] });
  assert.deepEqual(run({ days: [old], google, clock: "2027-01-01T04:59:59Z" }).methods, []);
  assert.deepEqual(run({ days: [old], google, clock: "2027-01-01T05:00:00Z" }).methods, ["POST", "GET"]);
  assert.deepEqual(JSON.parse(readSent()), { checkedOn: jan(1), days: [old] });
  const changed = openDay(jan(1), "15:00");
  const { methods, calls } = run({ days: [changed], google, clock: "2027-01-01T05:15:00Z" });
  assert.deepEqual(methods, fullFlow);
  assert.deepEqual(calls[4].body.specialHours.specialHourPeriods, [
    { startDate: date(jan(1)), openTime: { hours: 15, minutes: 0 }, closeTime: { hours: 20, minutes: 0 } },
  ]);
});

test("past dates alone never trigger a write, and removing the last future date sends an empty list", (t) => {
  const { run, sent } = sandbox(t);
  sent({ checkedOn: today, days: [closedDay(yesterday)] });
  assert.deepEqual(run({ google: listing([closedPeriod(yesterday)]) }).methods, []);
  sent({ checkedOn: today, days: [closedDay(jan(1))] });
  const { methods, calls } = run({ google: listing([closedPeriod(jan(1))]) });
  assert.deepEqual(methods, fullFlow);
  assert.deepEqual(calls[4].body, { specialHours: { specialHourPeriods: [] } });
});

test("check mode previews listing changes with before and after hours and validates without saving", (t) => {
  const { run, sent, readSent } = sandbox(t);
  sent({ checkedOn: today, days: [openDay(jan(2)), closedDay(jan(3))] });
  const original = readSent();
  const days = [closedDay(jan(1)), openDay(jan(2), "14:00")];
  const google = listing([closedPeriod(yesterday), openPeriod(jan(2)), closedPeriod(jan(3)),
    closedPeriod(jan(5))]);
  const { methods, stdout } = run({ mode: "check", event: "workflow_dispatch", days, google });
  assert.deepEqual(methods, ["POST", "GET", "VALIDATE"]);
  assert.deepEqual(stdout.trim().split(/\r?\n/), [
    "Add 2027-01-01: none -> Closed",
    "Change 2027-01-02: 13:00-20:00 -> 14:00-20:00",
    "Remove 2027-01-03: Closed -> none",
    "Google only 2027-01-05: Closed -> Closed",
  ]);
  assert.equal(readSent(), original);
  assert.deepEqual(run({ mode: "check", event: "workflow_dispatch", days: [openDay(jan(2)), closedDay(jan(3))],
    google }).methods, ["POST", "GET"]);
  assert.equal(readSent(), original);
});

test("off, unset and non-manual check touch neither files nor Google", (t) => {
  const { run, readSent } = sandbox(t);
  for (const mode of ["off", null, "check"]) {
    const { methods, stdout, stderr } = run({ mode, writeMap: false });
    assert.deepEqual(methods, []);
    assert.equal(stdout + stderr, "");
    assert.throws(readSent, { code: "ENOENT" });
  }
});

test("regular-hours drift fails after live sync is saved and after check validation", (t) => {
  const { run, sent, readSent } = sandbox(t);
  sent({ checkedOn: yesterday, days: [] });
  const original = readSent();
  const google = listing([], weekdayHours.filter((period) => period.openDay !== "MONDAY").concat({
    openDay: "TUESDAY", closeDay: "TUESDAY", openTime: {}, closeTime: { hours: 15 },
  }));
  for (const mode of ["live", "check"]) {
    sent({ checkedOn: yesterday, days: [] });
    const { methods, stderr } = run({ mode, event: "workflow_dispatch", status: 1,
      days: [closedDay(jan(1))], google });
    assert.deepEqual(methods, mode === "live" ? fullFlow : ["POST", "GET", "VALIDATE"]);
    assert.match(stderr, /Google regular hours differ on Monday, Tuesday\./);
    assert.equal(readSent(), mode === "live" ? JSON.stringify({ checkedOn: today, days: [closedDay(jan(1))] }, null, 2) + "\n" : original);
  }
});

test("held attention dates preserve listing hours and their last sent value", (t) => {
  const { run, sent, readSent } = sandbox(t);
  const held = jan(1);
  const oldSent = openDay(held);
  const google = listing([openPeriod(held, 15, 18), closedPeriod(jan(3))]);
  const days = [closedDay(jan(2))];
  const needsAttention = [held];
  sent({ checkedOn: yesterday, days: [oldSent] });
  const original = readSent();
  const preview = run({ mode: "check", event: "workflow_dispatch", days, needsAttention, google });
  assert.deepEqual(preview.methods, ["POST", "GET", "VALIDATE"]);
  assert.deepEqual(preview.stdout.trim().split(/\r?\n/), [
    "Add 2027-01-02: none -> Closed",
    "Google only 2027-01-03: Closed -> Closed",
    "Held 2027-01-01: 15:00-18:00 -> 15:00-18:00",
  ]);
  assert.equal(readSent(), original);

  const live = run({ days, needsAttention, google });
  assert.deepEqual(live.methods, fullFlow);
  assert.deepEqual(live.calls[4].body.specialHours.specialHourPeriods, [
    { startDate: date(held), openTime: { hours: 15, minutes: 0 }, closeTime: { hours: 18, minutes: 0 } },
    closedPeriod(jan(2)), closedPeriod(jan(3)),
  ]);
  assert.deepEqual(JSON.parse(readSent()), { checkedOn: today, days: [oldSent, closedDay(jan(2))] });
});

test("a calendar day is still sent when it also needs attention", (t) => {
  const { run, sent, readSent } = sandbox(t);
  const dateWithHours = jan(4);
  const prior = openDay(dateWithHours);
  const changed = openDay(dateWithHours, "14:00");
  sent({ checkedOn: yesterday, days: [prior] });
  const { methods, calls } = run({ days: [changed], needsAttention: [dateWithHours],
    google: listing([openPeriod(dateWithHours)]) });
  assert.deepEqual(methods, fullFlow);
  assert.deepEqual(calls[4].body.specialHours.specialHourPeriods, [
    { startDate: date(dateWithHours), openTime: { hours: 14, minutes: 0 }, closeTime: { hours: 20, minutes: 0 } },
  ]);
  assert.deepEqual(JSON.parse(readSent()), { checkedOn: today, days: [changed] });
});

test("live mode rereads special hours after validation and stops if they changed", (t) => {
  const { run, sent, readSent } = sandbox(t);
  sent({ checkedOn: yesterday, days: [] });
  const original = readSent();
  const changed = listing([closedPeriod(jan(3))]);
  const { methods, stderr } = run({ days: [closedDay(jan(1))], google: listing([closedPeriod(jan(2))]),
    responses: [null, null, null, { body: changed }], status: 1 });
  assert.deepEqual(methods, ["POST", "GET", "VALIDATE", "GET"]);
  assert.match(stderr, /special hours changed during validation; will try again next run/);
  assert.equal(readSent(), original);
});

test("a Google overnight period stays until its end date passes", (t) => {
  const { run, sent } = sandbox(t);
  sent({ checkedOn: today, days: [] });
  const overnight = { ...openPeriod(yesterday, 21, 0), endDate: date(today) };
  const { methods, calls } = run({ days: [closedDay(jan(1))],
    google: listing([overnight, closedPeriod(yesterday)]) });
  assert.deepEqual(methods, fullFlow);
  assert.deepEqual(calls[4].body.specialHours.specialHourPeriods, [
    { ...overnight, openTime: { hours: 21, minutes: 0 }, closeTime: { hours: 0, minutes: 0 } },
    closedPeriod(jan(1)),
  ]);
});

test("failed validation and differing read-back leave sent bytes intact and sanitize all output", (t) => {
  const { run, sent, readSent } = sandbox(t);
  sent({ checkedOn: yesterday, days: [] });
  const original = readSent();
  const days = [openDay(jan(1), "00:00")];
  const leaked = "fake-client-secret fake-access-token fake-location-id fake-account-id private calendar title";
  const response = { status: 400, body: { error: {
    status: "INVALID_ARGUMENT", message: leaked, errors: [{ reason: "badRequest" }],
    details: [{ reason: "OVERLAPPED_SPECIAL_HOURS" }, { reason: "fake-refresh-token" }],
  } } };
  const invalid = run({ days, responses: [null, null, response], status: 1 });
  assert.deepEqual(invalid.methods, ["POST", "GET", "VALIDATE"]);
  assert.match(invalid.stderr, /HTTP 400, INVALID_ARGUMENT, badRequest, OVERLAPPED_SPECIAL_HOURS/);
  assert.equal(readSent(), original);
  const mismatch = run({ days, responses: [null, null, null, null, { body: listing([closedPeriod(jan(1))]) }], status: 1 });
  assert.deepEqual(mismatch.methods, fullFlow);
  assert.match(mismatch.stderr, /read-back did not match/);
  assert.equal(readSent(), original);

  const untrusted = run({ days, responses: [null, { status: 403, body: { error: {
    status: "fake-location-id", reason: leaked, details: [{ reason: "fake-account-id" }],
  } } }], status: 1 });
  assert.deepEqual(untrusted.methods, ["POST", "GET"]);
  assert.match(untrusted.stderr, /HTTP 403\)\./);
  assert.equal(readSent(), original);
});

test("transient errors retry with a three-attempt limit and a refused token names setup", (t) => {
  const { run, sent, readSent } = sandbox(t);
  sent({ checkedOn: yesterday, days: [] });
  const original = readSent();
  const refused = run({ responses: [{ status: 400, body: { error: "invalid_grant",
    error_description: "fake-refresh-token private calendar title" } }], status: 1 });
  assert.deepEqual(refused.methods, ["POST"]);
  assert.match(refused.stderr, /Run scripts\/setup-google-hours.mjs again/);
  assert.equal(readSent(), original);

  const exhausted = run({ status: 1, responses: [
    null, { status: 429 }, { timeout: true }, { status: 503, body: { error: { status: "UNAVAILABLE" } } },
  ] });
  assert.deepEqual(exhausted.methods, ["POST", "GET", "GET", "GET"]);
  assert.match(exhausted.stderr, /HTTP 503, UNAVAILABLE/);
  assert.equal(readSent(), original);
  const recovered = run({ days: [closedDay(jan(1))], responses: [
    { timeout: true }, { status: 502 }, null, { status: 429 }, null, null, null, null,
  ] });
  assert.deepEqual(recovered.methods, ["POST", "POST", "POST", "GET", "GET", "VALIDATE", "GET", "PATCH", "GET"]);
});

test("sync CLI rejects stale data and endpoint overrides, and never follows redirects", (t) => {
  const { run, readSent } = sandbox(t);
  assert.deepEqual(run({ status: 1, from: jan(1) }).methods, []);
  const invalidMode = run({ mode: "typo", status: 1 });
  assert.deepEqual(invalidMode.methods, []);
  assert.match(invalidMode.stderr, /Invalid Google hours mode/);
  assert.deepEqual(run({ status: 1, config: { GOOGLE_HOURS_LOCATION: "https://fake-location-id.invalid" } }).methods, []);
  const redirected = run({ status: 1, responses: [{ status: 307,
    headers: { Location: "https://fake-location-id.invalid" } }] });
  assert.deepEqual(redirected.methods, ["POST"]);
  assert.match(redirected.stderr, /HTTP 307/);
  assert.throws(readSent, { code: "ENOENT" });
});

test("workflow isolates sync jobs and retries record pushes without cancelling runs", () => {
  const workflow = readFileSync(new URL("../../.github/workflows/sync-hours.yml", import.meta.url), "utf8");
  assert.doesNotMatch(workflow, /^concurrency:/m);
  assert.match(workflow, /sync:\s+concurrency:\s+group: sync-hours-data\s+cancel-in-progress: false/);
  assert.match(workflow, /google-hours:\s+needs: sync[\s\S]+?concurrency:\s+group: google-hours\s+cancel-in-progress: false/);
  assert.equal((workflow.match(/for attempt in 1 2 3; do/g) || []).length, 2);
  assert.match(workflow, /git fetch origin main:refs\/remotes\/origin\/main\s+git rebase origin\/main/);
  assert.match(workflow, /always\(\) && !cancelled\(\) && vars\.GOOGLE_HOURS_MODE == 'live'/);
  assert.match(workflow, /hours-attention:\s+needs: sync[\s\S]+?always\(\) && !cancelled\(\)/);
  assert.match(workflow, /vars\.GOOGLE_HOURS_MODE != '' && vars\.GOOGLE_HOURS_MODE != 'off'/);
  assert.match(workflow, /vars\.GOOGLE_HOURS_MODE != 'check' \|\| github\.event_name == 'workflow_dispatch'/);
});
