import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const script = fileURLToPath(new URL("../setup-google-hours.mjs", import.meta.url));
const preload = new URL("./fixtures/fake-google-setup.mjs", import.meta.url).href;
const secretNames = ["GOOGLE_HOURS_CLIENT_ID", "GOOGLE_HOURS_CLIENT_SECRET",
  "GOOGLE_HOURS_REFRESH_TOKEN", "GOOGLE_HOURS_LOCATION"];

function runSetup(t, { status = 0, policyType = "branch", failSecret, deny, insideRepo } = {}) {
  const cwd = mkdtempSync(join(tmpdir(), "google-hours-setup-test-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const client = join(cwd, "client.json");
  writeFileSync(client, JSON.stringify({ installed: {
    client_id: "fake-client-id", client_secret: "fake-client-secret",
    auth_uri: "https://untrusted.invalid/authorize", token_uri: "https://untrusted.invalid/token",
  } }));
  writeFileSync(join(cwd, "setup-options.json"), JSON.stringify({ policyType, failSecret, deny }));
  const callsFile = join(cwd, "setup-calls.jsonl");
  writeFileSync(callsFile, "");
  const result = spawnSync(process.execPath, ["--import", preload, script, insideRepo ? script : client], {
    cwd, input: "2\n", encoding: "utf8", timeout: 12_000,
    env: { ...process.env, NODE_OPTIONS: "", GH_DEBUG: "api" },
  });
  assert.ifError(result.error);
  const output = result.stdout + result.stderr;
  assert.doesNotMatch(output, /fake-[\w-]*(?:id|secret|token|code)|private calendar title/);
  assert.equal(result.status, status, output);
  const calls = readFileSync(callsFile, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
  return { ...result, output, calls };
}

test("setup CLI checks loopback state and PKCE, lists paginated locations, and scopes secrets on stdin", (t) => {
  const { output, calls } = runSetup(t);
  assert.match(output, /1\. Other Venue[\s\S]+2\. Test Venue, 1 Test Street/);
  assert.match(output, /environment secrets saved/);
  assert.equal(calls.filter(({ gh }) => gh).length, 4);
  assert.deepEqual(calls[2], { rejectedState: true });
  assert.deepEqual(calls.filter(({ google }) => google).map(({ page }) => page),
    [null, null, "accounts-next", null, "locations-next", null]);
  assert.deepEqual(calls.filter(({ secretOnStdin }) => secretOnStdin).map(({ secretOnStdin }) => secretOnStdin),
    secretNames);
});

test("setup CLI refuses checkout files, a tag rule, denied consent, and leaks no gh errors", (t) => {
  const local = runSetup(t, { insideRepo: true, status: 1 });
  assert.match(local.stderr, /outside the checkout/);
  assert.deepEqual(local.calls, []);
  const tag = runSetup(t, { policyType: "tag", status: 1 });
  assert.match(tag.stderr, /only the main branch/);
  assert.equal(tag.calls.length, 2);
  const denied = runSetup(t, { deny: true, status: 1 });
  assert.match(denied.stderr, /authorization was denied/);
  assert.deepEqual(denied.calls.slice(2), [{ rejectedState: true }]);
  const failed = runSetup(t, { failSecret: "GOOGLE_HOURS_CLIENT_SECRET", status: 1 });
  assert.match(failed.stderr, /Could not save all Google hours environment secrets/);
  assert.doesNotMatch(failed.stdout, /environment secrets saved/);
});
