import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { newlyFlaggedDates, prepareGeneratedFile } from "../prepare-hours-commit.mjs";
import { generateAt } from "./generator-helpers.mjs";

const now = "2026-12-31T05:15:00.000Z";
const today = "2026-12-31";
const normalThursday = { day: "Today", open: "12 pm", close: "8 pm" };

function event(uid, start, end, summary, ...properties) {
  return ["BEGIN:VEVENT", `UID:${uid}`, `DTSTART;VALUE=DATE:${start}`, `DTEND;VALUE=DATE:${end}`,
    `SUMMARY:${summary}`, ...properties, "END:VEVENT"].join("\n");
}

function calendar(...entries) {
  return ["BEGIN:VCALENDAR", "VERSION:2.0", ...entries, "END:VCALENDAR"].join("\n");
}

const hoursDay = (date, open, close) => ({ date, closed: false, open, close });
const normalWeeklySeries = () => [
  event("normal-sunday", "20261227", "20261228", "Open 10am-8pm", "RRULE:FREQ=WEEKLY;BYDAY=SU"),
  event("normal-monday", "20261228", "20261229", "Open 12pm-8pm", "RRULE:FREQ=WEEKLY;BYDAY=MO"),
  event("legacy-tuesday", "20261229", "20261230", "Closed", "RRULE:FREQ=WEEKLY;BYDAY=TU"),
  event("legacy-wednesday", "20261230", "20261231", "Closed", "RRULE:FREQ=WEEKLY;BYDAY=WE"),
  event("normal-thursday", "20261231", "20270101", "Open 12pm-8pm", "RRULE:FREQ=WEEKLY;BYDAY=TH"),
  event("normal-friday", "20270101", "20270102", "Open 12pm-8pm", "RRULE:FREQ=WEEKLY;BYDAY=FR"),
  event("normal-saturday", "20270102", "20270103", "Open 10am-8pm", "RRULE:FREQ=WEEKLY;BYDAY=SA"),
];

function calendarWithNormalWeeklySeries(...entries) {
  return calendar(...normalWeeklySeries(), ...entries);
}

const bonusTuesdaySeries = () =>
  event("bonus-tuesday", "20261229", "20261230", "Open 12pm-8pm", "RRULE:FREQ=WEEKLY;BYDAY=TU");

test("a one-off multi-day closure beats normal weekly hours on every covered day", () => {
  generateAt(now, (read) => {
    const hours = JSON.parse(read("hours"));
    const map = JSON.parse(read("map-hours"));
    assert.deepEqual(hours.rows.slice(0, 3), [
      { day: "Today", open: "Closed", close: "Closed" },
      { day: "Friday", open: "Closed", close: "Closed" },
      { day: "Saturday", open: "Closed", close: "Closed" },
    ]);
    assert.deepEqual(map.days.filter(({ date }) => [today, "2027-01-01", "2027-01-02"].includes(date)), [
      { date: today, closed: true }, { date: "2027-01-01", closed: true }, { date: "2027-01-02", closed: true },
    ]);
  }, { calendar: calendarWithNormalWeeklySeries(event("one-off-closure", "20261231", "20270103", "Closed")) });
});

test("a shorter matching one-off opening wins inside a one-off multi-day closure", () => {
  generateAt(now, (read) => {
    const hours = JSON.parse(read("hours"));
    const map = JSON.parse(read("map-hours"));
    assert.deepEqual(hours.rows.slice(0, 3), [
      { day: "Today", open: "Closed", close: "Closed" },
      { day: "Friday", open: "12 pm", close: "8 pm" },
      { day: "Saturday", open: "Closed", close: "Closed" },
    ]);
    assert.deepEqual(map.days.filter(({ date }) => [today, "2027-01-01", "2027-01-02"].includes(date)), [
      { date: today, closed: true }, { date: "2027-01-02", closed: true },
    ]);
  }, { calendar: calendarWithNormalWeeklySeries(
    event("one-off-closure", "20261231", "20270103", "Closed"),
    event("one-off-friday-opening", "20270101", "20270102", "Open 12pm-8pm"),
  ) });
});

test("a one-day closure wins over the bonus Tuesday series and legacy weekly closure", () => {
  generateAt(now, (read) => {
    const hours = JSON.parse(read("hours"));
    const special = JSON.parse(read("special-hours"));
    assert.deepEqual(hours.rows[5], { day: "Tuesday", open: "Closed", close: "Closed" });
    assert.ok(!special.rows.some(({ date }) => date === "1/5"));
    assert.deepEqual(special.rows.find(({ date }) => date === "1/12"), {
      type: "Bonus Hours", date: "1/12", open: "12 pm", close: "8 pm",
    });
  }, { calendar: calendarWithNormalWeeklySeries(
    bonusTuesdaySeries(),
    event("one-off-tuesday-closure", "20270105", "20270106", "Closed"),
  ) });
});

test("a one-off Monday-to-Wednesday closure beats weekly hours and closures", () => {
  generateAt(now, (read) => {
    const hours = JSON.parse(read("hours"));
    assert.deepEqual(hours.rows.slice(4, 7), [
      { day: "Monday", open: "Closed", close: "Closed" },
      { day: "Tuesday", open: "Closed", close: "Closed" },
      { day: "Wednesday", open: "Closed", close: "Closed" },
    ]);
  }, { calendar: calendarWithNormalWeeklySeries(
    bonusTuesdaySeries(),
    event("one-off-midweek-closure", "20270104", "20270107", "Closed"),
  ) });
});

test("a repeating multi-day closure beats matching normal weekly hours", () => {
  generateAt(now, (read) => {
    const hours = JSON.parse(read("hours"));
    const map = JSON.parse(read("map-hours"));
    assert.deepEqual(hours.rows.slice(1, 3), [
      { day: "Friday", open: "Closed", close: "Closed" },
      { day: "Saturday", open: "Closed", close: "Closed" },
    ]);
    assert.deepEqual(map.days.filter(({ date }) => ["2027-01-01", "2027-01-02"].includes(date)), [
      { date: "2027-01-01", closed: true }, { date: "2027-01-02", closed: true },
    ]);
  }, { calendar: calendarWithNormalWeeklySeries(
    event("repeating-two-day-closure", "20270101", "20270103", "Closed", "RRULE:FREQ=WEEKLY;BYDAY=FR"),
  ) });
});

test("a bonus Tuesday series beats the legacy weekly Tuesday closure", () => {
  generateAt(now, (read) => {
    const hours = JSON.parse(read("hours"));
    const special = JSON.parse(read("special-hours"));
    const map = JSON.parse(read("map-hours"));
    assert.deepEqual(hours.rows[5], { day: "Tuesday", open: "12 pm", close: "8 pm" });
    assert.deepEqual(special.rows.find(({ date }) => date === "1/5"), {
      type: "Bonus Hours", date: "1/5", open: "12 pm", close: "8 pm",
    });
    assert.ok(map.days.some(({ date, open, close }) => date === "2027-01-05" && open === "12:00" && close === "20:00"));
  }, { calendar: calendarWithNormalWeeklySeries(bonusTuesdaySeries()) });
});

test("recognized prefixes accept case, spacing, separators, and inferred opening meridiem", () => {
  const cases = [
    ["  oPeN 12-5pm", "12:00", "17:00"],
    ["Exhibit 11-5pm", "11:00", "17:00"],
    ["Hours 1:15 p.m. – 7:30 p.m.", "13:15", "19:30"],
    ["Bonus Hours 9am to 8pm", "09:00", "20:00"],
    ["Limited Hours 1pm-5pm", "13:00", "17:00"],
    ["Special Hours:1pm-8pm", "13:00", "20:00"],
  ];
  for (const [title, open, close] of cases) {
    generateAt(now, (read) => {
      const map = JSON.parse(read("map-hours"));
      assert.deepEqual(map.days, [hoursDay(today, open, close)], title);
      assert.ok(!map.needsAttention.includes(today), title);
    }, { calendar: calendar(event("hours", "20261231", "20270101", title)) });
  }
});

test("ignored entries use normal hours and missing normally open days need attention", () => {
  const titles = ["No School", "Staff OOO", "Event 6pm-9pm", "Private Event 4-11pm",
    "Private Exhibit Event 4pm-11pm", "Openhouse 1pm-3pm", ""];
  const hadHours = event("anchor", "20270101", "20270102", "Hours 12pm-8pm");
  for (const title of titles) {
    generateAt(now, (read, result) => {
      const map = JSON.parse(read("map-hours"));
      assert.deepEqual(JSON.parse(read("hours")).rows[0], normalThursday, title);
      assert.deepEqual(map.days, [], title);
      assert.ok(map.needsAttention.includes(today), title);
      assert.ok(!map.needsAttention.includes("2027-01-01"), title);
      assert.equal(result.stderr, "");
    }, { calendar: calendar(hadHours, event("ignored-thu", "20261231", "20270101", title),
      event("ignored-fri", "20270101", "20270102", title)) });
  }
});

test("malformed hours need attention even alongside a valid hours entry", () => {
  const titles = ["Open 12 - 7:30", "Early open 10:30am for members", "Early exhibit 10am-4pm",
    "Open 5pm-1pm", "Open 5pm-5pm", "Open 10:60am-5pm", "Open 112pm-5pm", "Open 10am-5pm9"];
  const regular = event("regular", "20261231", "20270101", "Open 12pm-8pm");
  for (const title of titles) {
    generateAt(now, (read, result) => {
      const mapText = read("map-hours");
      assert.ok(JSON.parse(mapText).needsAttention.includes(today), title);
      assert.deepEqual(JSON.parse(read("hours")).rows[0], normalThursday, title);
      for (const output of [result.stdout, result.stderr, mapText, read("hours"), read("special-hours"), read("open-windows")]) {
        assert.ok(!output.includes(title), title);
      }
    }, { calendar: calendar(regular, event("bad", "20261231", "20270101", title)) });
  }
});

test("multi-day all-day entries cover in-progress, cross-month, repeating, and window-end dates", () => {
  const text = calendar(
    event("in-progress", "20261230", "20270102", "Closed"),
    event("cross-month", "20270102", "20270105", "Closed"),
    event("one-day-opening-first", "20270102", "20270103", "Open 10am-8pm"),
    event("one-day-opening-inside", "20270103", "20270104", "Open 1pm-8pm"),
    event("repeating-multi-day", "20270105", "20270107", "Open 11am-8pm", "RRULE:FREQ=WEEKLY;BYDAY=TU;COUNT=2"),
    event("multi-day-note", "20270108", "20270111", "NOTE: Shared public note"),
    event("past-window", "20270212", "20270217", "Closed"),
  );

  generateAt(now, (read) => {
    const map = JSON.parse(read("map-hours"));
    assert.deepEqual(map.days, [
      { date: today, closed: true }, { date: "2027-01-01", closed: true },
      hoursDay("2027-01-03", "13:00", "20:00"), { date: "2027-01-04", closed: true },
      hoursDay("2027-01-05", "11:00", "20:00"), hoursDay("2027-01-06", "11:00", "20:00"),
      hoursDay("2027-01-12", "11:00", "20:00"), hoursDay("2027-01-13", "11:00", "20:00"),
      { date: "2027-02-12", closed: true },
      { date: "2027-02-13", closed: true },
    ]);
    assert.deepEqual(JSON.parse(read("hours")).rows.slice(0, 3), [
      { day: "Today", open: "Closed", close: "Closed" },
      { day: "Friday", open: "Closed", close: "Closed" },
      { day: "Saturday", open: "10 am", close: "8 pm" },
    ]);
    assert.deepEqual(JSON.parse(read("special-hours")).notes, [{ text: "Shared public note" }]);
  }, { calendar: text });
});

test("daily and weekly COUNT ends from the series start, including excluded and overridden slots", () => {
  const text = calendar(
    event("daily-count", "20261231", "20270101", "Open 1pm-7pm", "RRULE:FREQ=DAILY;COUNT=4",
      "EXDATE;VALUE=DATE:20270101"),
    event("weekly-count", "20270105", "20270106", "Open 11am-8pm", "RRULE:FREQ=WEEKLY;BYDAY=TU;COUNT=3"),
    event("weekly-count", "20270112", "20270113", "Closed", "RECURRENCE-ID;VALUE=DATE:20270112"),
    ["BEGIN:VEVENT", "UID:weekly-count", "RECURRENCE-ID;VALUE=DATE:20270119", "STATUS:CANCELLED", "END:VEVENT"].join("\n"),
  );

  generateAt(now, (read) => {
    assert.deepEqual(JSON.parse(read("map-hours")).days, [
      hoursDay(today, "13:00", "19:00"), hoursDay("2027-01-02", "13:00", "19:00"),
      hoursDay("2027-01-03", "13:00", "19:00"), hoursDay("2027-01-05", "11:00", "20:00"),
    ]);
    assert.deepEqual(JSON.parse(read("special-hours")).rows.at(-1), {
      type: "Bonus Hours", date: "1/5", open: "11 am", close: "8 pm",
    });
  }, { calendar: text });
});

test("event titles never change hours, and a closed event title needs attention", () => {
  const text = calendar(
    event("private-event", "20261231", "20270101", "Private Event 6pm-9pm (closed to guests)"),
    event("public-event", "20270101", "20270102", "Event 6pm-9pm (closed to guests)"),
    event("ordinary-closure", "20270102", "20270103", "Closed"),
  );
  generateAt(now, (read) => {
    const map = JSON.parse(read("map-hours"));
    assert.deepEqual(map.days, [{ date: "2027-01-02", closed: true }]);
    assert.ok(map.needsAttention.includes(today));
    assert.ok(map.needsAttention.includes("2027-01-01"));
    assert.deepEqual(JSON.parse(read("hours")).rows[0], normalThursday);
  }, { calendar: text });
});

test("weekly hours, special rows and the map agree across the whole week", () => {
  const text = calendar(
    event("thu", "20261231", "20270101", "Open 1pm-8pm"),
    event("note", "20261231", "20270101", "  nOtE: Closed is only part of this public note."),
    event("fri", "20270101", "20270102", "Open 12pm-8pm, CLOSED for maintenance"),
    event("sat", "20270102", "20270103", "Bonus Hours 9am-8pm"),
    event("mon", "20270104", "20270105", "Hours 12pm-8pm"),
    event("tue-closed", "20261229", "20261230", "Closed", "RRULE:FREQ=WEEKLY;BYDAY=TU"),
    event("tue-bonus", "20270105", "20270106", "Exhibit 11am-8pm"),
    event("wed-event", "20270106", "20270107", "Private exhibit Event 2pm-4pm"),
    event("through", "20270213", "20270214", "Open 11am-8pm"),
    event("after", "20270214", "20270215", "Open 1pm-4pm"),
  );

  generateAt(now, (read) => {
    const map = JSON.parse(read("map-hours"));
    const hours = JSON.parse(read("hours"));
    const special = JSON.parse(read("special-hours"));
    assert.deepEqual(Object.keys(map), ["generatedAt", "timeZone", "from", "through", "days", "needsAttention"]);
    assert.equal(map.generatedAt, now);
    assert.equal(map.timeZone, "America/New_York");
    assert.equal(map.from, today);
    assert.equal(map.through, "2027-02-13");
    assert.deepEqual(map.days, [
      hoursDay(today, "13:00", "20:00"), { date: "2027-01-01", closed: true },
      hoursDay("2027-01-02", "09:00", "20:00"), hoursDay("2027-01-05", "11:00", "20:00"),
      hoursDay("2027-02-13", "11:00", "20:00"),
    ]);
    assert.deepEqual(special.rows, [
      { type: "Limited Hours", date: "12/31", open: "1 pm", close: "8 pm" },
      { type: "Limited Hours", date: "1/1", open: "Closed", close: "Closed" },
      { type: "Bonus Hours", date: "1/2", open: "9 am", close: "8 pm" },
      { type: "Bonus Hours", date: "1/5", open: "11 am", close: "8 pm" },
      { type: "Limited Hours", date: "2/13", open: "11 am", close: "8 pm" },
    ]);
    assert.deepEqual(special.notes, [{ text: "Closed is only part of this public note." }]);
    assert.deepEqual(hours.rows, [
      { day: "Today", open: "1 pm", close: "8 pm" },
      { day: "Friday", open: "Closed", close: "Closed" },
      { day: "Saturday", open: "9 am", close: "8 pm" },
      { day: "Sunday", open: "10 am", close: "8 pm" },
      { day: "Monday", open: "12 pm", close: "8 pm" },
      { day: "Tuesday", open: "11 am", close: "8 pm" },
      { day: "Wednesday", open: "Closed", close: "Closed" },
    ]);
    assert.deepEqual(map.needsAttention.filter((date) => date < "2027-01-07"), ["2027-01-03"]);
    assert.deepEqual([...new Set(map.needsAttention)].sort(), map.needsAttention);
  }, { calendar: text });
});

test("edited, moved, cancelled and deleted occurrences replace only the targeted dates and series", () => {
  const recurring = "RRULE:FREQ=WEEKLY;BYDAY=TU";
  const text = calendar(
    event("legacy", "20261229", "20261230", "Closed", recurring),
    event("bonus", "20261229", "20261230", "Bonus Hours 12pm-8pm", recurring,
      "EXDATE;VALUE=DATE:20270112,20270119", "EXDATE;VALUE=DATE:20270126"),
    event("bonus", "20270105", "20270106", "Closed", "RECURRENCE-ID;VALUE=DATE:20270105"),
    event("independent", "20270119", "20270120", "Open 2pm-5pm"),
    event("bonus", "20270203", "20270204", "Special Hours 1pm-8pm", "RECURRENCE-ID;VALUE=DATE:20270202"),
    ["BEGIN:VEVENT", "UID:bonus", "RECURRENCE-ID;VALUE=DATE:20270209", "STATUS:CANCELLED", "END:VEVENT"].join("\n"),
  );
  generateAt(now, (read) => {
    assert.deepEqual(JSON.parse(read("map-hours")).days, [
      hoursDay("2027-01-19", "14:00", "17:00"), hoursDay("2027-02-03", "13:00", "20:00"),
    ]);
    assert.deepEqual(JSON.parse(read("hours")).rows[5], { day: "Tuesday", open: "Closed", close: "Closed" });
  }, { calendar: text });
});

test("a daily series supplies every occurrence in the weekly table", () => {
  generateAt(now, (read) => {
    assert.deepEqual(JSON.parse(read("hours")).rows.map(({ open, close }) => [open, close]),
      Array.from({ length: 7 }, () => ["1 pm", "7 pm"]));
  }, { calendar: calendar(event("daily", "20261224", "20261225", "Open 1pm-7pm", "RRULE:FREQ=DAILY")) });
});

test("empty or unusable calendar fails the CLI before any generated file is written", () => {
  const names = ["hours", "special-hours", "open-windows", "map-hours"];
  const existing = Object.fromEntries(names.map((name) => [name, `last good ${name}\n`]));
  const cases = [
    { calendar: calendar(), initialData: {} },
    { calendar: calendar(
      event("private", "20261231", "20270101", "Private Event 6pm-9pm"),
      event("bad", "20261231", "20270101", "Open 12 - 7:30"),
      event("past", "20261230", "20261231", "Closed"),
      event("future", "20270214", "20270215", "Open 12pm-8pm"),
    ), initialData: existing },
  ];
  for (const options of cases) {
    generateAt(now, (read, result, scratch) => {
      const expectedFiles = Object.keys(options.initialData).map((name) => `${name}.json`).sort();
      assert.deepEqual(readdirSync(join(scratch, "data")).sort(), expectedFiles);
      for (const [name, contents] of Object.entries(options.initialData)) {
        assert.equal(read(name), contents);
      }
      assert.equal(result.stdout, "");
      assert.equal(result.stderr.trim(), "Hours data sync failed. No recognized hours or closures in the 45-day window.");
    }, { ...options, status: 1 });
  }
});

test("a cut-off calendar fails before writing any generated file", () => {
  const initialData = { hours: "keep hours\n", "special-hours": "keep specials\n",
    "open-windows": "keep windows\n", "map-hours": "keep map\n" };
  const truncated = `${calendar(event("anchor", "20261231", "20270101", "Open 12pm-8pm"))}\n`;
  generateAt(now, (read, result, scratch) => {
    assert.deepEqual(readdirSync(join(scratch, "data")).sort(),
      Object.keys(initialData).map((name) => `${name}.json`).sort());
    for (const [name, contents] of Object.entries(initialData)) assert.equal(read(name), contents);
    assert.equal(result.stdout, "");
    assert.equal(result.stderr.trim(), "Hours data sync failed. Calendar feed is incomplete.");
  }, { calendar: truncated.replace("END:VCALENDAR", ""), initialData, status: 1 });
});

test("attention alerts compare dates with the committed map and timestamp-only updates keep its bytes", () => {
  const payload = (generatedAt, needsAttention) => JSON.stringify({ generatedAt, needsAttention }) + "\n";
  const first = payload(now, [today, "2027-01-01"]);
  const repeated = payload("2027-01-01T01:15:00Z", [today, "2027-01-01"]);
  const changed = payload("2027-01-01T01:15:00Z", ["2027-01-01", "2027-01-02"]);
  assert.deepEqual(newlyFlaggedDates(first, null), [today, "2027-01-01"]);
  assert.deepEqual(newlyFlaggedDates(repeated, first), []);
  assert.deepEqual(newlyFlaggedDates(changed, repeated), ["2027-01-02"]);
  assert.equal(prepareGeneratedFile(repeated, first), first);
  assert.equal(prepareGeneratedFile(changed, first), changed);
});
