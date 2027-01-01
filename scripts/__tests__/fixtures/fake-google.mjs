import assert from "node:assert/strict";
import { appendFileSync, readFileSync } from "node:fs";

const { now, listing, responses } = JSON.parse(readFileSync("google-fixture.json", "utf8"));
const Clock = Date;
globalThis.Date = class extends Clock {
  constructor(...args) { super(...(args.length ? args : [now])); }
  static now() { return new Clock(now).getTime(); }
};
let current = listing;
let count = 0;

globalThis.fetch = async (input, options) => {
  const url = new URL(input);
  const call = {
    endpoint: `${url.origin}${url.pathname}`,
    query: Object.fromEntries(url.searchParams),
    method: options.method,
    redirect: options.redirect,
    type: options.headers?.["Content-Type"],
    auth: options.headers?.Authorization,
    body: options.body instanceof URLSearchParams
      ? Object.fromEntries(options.body) : options.body && JSON.parse(options.body),
  };
  appendFileSync("google-calls.jsonl", `${JSON.stringify(call)}\n`);
  assert.equal(options.redirect, "manual");
  assert.ok(options.signal instanceof AbortSignal);
  if (options.signal.aborted) throw options.signal.reason;
  const fault = responses[count++];
  if (fault?.timeout) throw new DOMException("synthetic timeout with private calendar title", "TimeoutError");
  if (fault?.status) {
    return new Response(JSON.stringify(fault.body), { status: fault.status, headers: fault.headers });
  }
  if (fault?.body) return Response.json(fault.body);

  if (url.href === "https://oauth2.googleapis.com/token") {
    assert.equal(call.method, "POST");
    assert.deepEqual(call.body, {
      client_id: "fake-client-id", client_secret: "fake-client-secret",
      refresh_token: "fake-refresh-token", grant_type: "refresh_token",
    });
    return Response.json({ access_token: "fake-access-token" });
  }
  assert.equal(call.endpoint, "https://mybusinessbusinessinformation.googleapis.com/v1/locations/fake-location-id");
  assert.equal(call.auth, "Bearer fake-access-token");
  assert.ok(current);
  if (call.method === "GET") {
    assert.deepEqual(call.query, { readMask: "regularHours,specialHours" });
    return Response.json(current);
  }
  assert.equal(call.method, "PATCH");
  assert.equal(call.type, "application/json");
  assert.deepEqual(Object.keys(call.body), ["specialHours"]);
  if (url.searchParams.has("validateOnly")) {
    assert.deepEqual(call.query, { updateMask: "specialHours", validateOnly: "true" });
    return new Response(null, { status: 204 });
  }
  assert.deepEqual(call.query, { updateMask: "specialHours" });
  // Simulate protobuf omitting zero-valued fields, plus API reordering and
  // adding an explicit same-day endDate to an open period.
  const specialHourPeriods = [...call.body.specialHours.specialHourPeriods].reverse().map((period) => {
    if (period.closed) return period;
    const omitZeros = (time) => Object.fromEntries(Object.entries(time).filter(([, n]) => n !== 0));
    return { ...period, closed: false, endDate: period.endDate ?? period.startDate,
      openTime: omitZeros(period.openTime), closeTime: omitZeros(period.closeTime) };
  });
  current = { ...current, specialHours: { specialHourPeriods } };
  return Response.json(current);
};
