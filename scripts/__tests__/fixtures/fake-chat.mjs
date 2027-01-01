import { appendFileSync, readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";

const { now, responseStatus } = JSON.parse(readFileSync("chat-fixture.json", "utf8"));
const Clock = Date;
globalThis.Date = class extends Clock {
  constructor(...args) { super(...(args.length ? args : [now])); }
  static now() { return new Clock(now).getTime(); }
};
const createTimeout = AbortSignal.timeout.bind(AbortSignal);
let timeout;
AbortSignal.timeout = (milliseconds) => {
  timeout = milliseconds;
  return createTimeout(milliseconds);
};

globalThis.fetch = async (url, { method, redirect, signal, headers, body }) => {
  appendFileSync("chat-calls.jsonl", `${JSON.stringify({
    url: String(url), method, redirect, timeout, headers, body: JSON.parse(body),
  })}\n`);
  if (responseStatus === "timeout") {
    await delay(30_000, undefined, { signal }).catch(() => { throw new Error(String(url)); });
    throw new Error("The request did not time out.");
  }
  return new Response(`private calendar title: ${url}`, {
    status: responseStatus,
    headers: responseStatus === 307 ? { Location: "https://redirect.invalid/" } : {},
  });
};
