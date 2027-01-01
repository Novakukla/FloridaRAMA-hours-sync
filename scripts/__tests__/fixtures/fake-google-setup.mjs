import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { appendFileSync, readFileSync } from "node:fs";
import { get } from "node:http";
import { syncBuiltinESMExports } from "node:module";

const { policyType, failSecret, deny } = JSON.parse(readFileSync("setup-options.json", "utf8"));
const record = (entry) => appendFileSync("setup-calls.jsonl", `${JSON.stringify(entry)}\n`);
const repository = "Novakukla/FloridaRAMA-hours-sync";
const environment = `repos/${repository}/environments/google-maps`;
const secrets = {
  GOOGLE_HOURS_CLIENT_ID: "fake-client-id",
  GOOGLE_HOURS_CLIENT_SECRET: "fake-client-secret",
  GOOGLE_HOURS_REFRESH_TOKEN: "fake-refresh-token",
  GOOGLE_HOURS_LOCATION: "locations/fake-location-id",
};
const issuedCode = "fake-oauth-code";
let challenge;
let callback;
let checkedState = false;

childProcess.execFileSync = (command, args, options) => {
  assert.equal(command, "gh");
  assert.equal(options.env.GH_DEBUG, "");
  assert.deepEqual(options.stdio, ["pipe", "pipe", "pipe"]);
  if (args[0] === "api") {
    const [action, flag, host, url] = args;
    assert.deepEqual([action, flag, host], ["api", "--hostname", "github.com"]);
    record({ gh: url });
    if (url === environment) {
      return JSON.stringify({ deployment_branch_policy: { protected_branches: false, custom_branch_policies: true } });
    }
    assert.equal(url, `${environment}/deployment-branch-policies`);
    return JSON.stringify({ total_count: 1, branch_policies: [{ name: "main", type: policyType }] });
  }
  const name = args[2];
  assert.deepEqual(args, ["secret", "set", name, "--env", "google-maps", "--repo", `github.com/${repository}`]);
  assert.equal(options.input, secrets[name]);
  record({ secretOnStdin: name });
  if (name === failSecret) throw new Error("fake-client-secret fake-location-id private calendar title");
  return "fake-refresh-token";
};

function visit(url) {
  return new Promise((resolve, reject) => {
    get(url, (response) => {
      response.resume();
      response.on("end", () => resolve(response.statusCode));
    }).on("error", reject);
  });
}

childProcess.spawn = (command, args, options) => {
  assert.ok(["rundll32.exe", "open", "xdg-open"].includes(command));
  assert.equal(options.stdio, "ignore");
  const child = new EventEmitter();
  const url = new URL(args.at(-1));
  assert.equal(url.origin + url.pathname, "https://accounts.google.com/o/oauth2/v2/auth");
  assert.equal(url.searchParams.get("client_id"), "fake-client-id");
  assert.equal(url.searchParams.get("scope"), "https://www.googleapis.com/auth/business.manage");
  assert.equal(url.searchParams.get("code_challenge_method"), "S256");
  assert.equal(url.searchParams.get("response_type"), "code");
  assert.equal(url.searchParams.get("access_type"), "offline");
  challenge = url.searchParams.get("code_challenge");
  const state = url.searchParams.get("state");
  assert.match(challenge, /^[A-Za-z0-9_-]{43}$/);
  assert.match(state, /^[A-Za-z0-9_-]{43}$/);
  callback = url.searchParams.get("redirect_uri");
  assert.match(callback, /^http:\/\/127\.0\.0\.1:\d+$/);
  (async () => {
    const bad = `${callback}?code=${issuedCode}&state=wrong`;
    assert.equal(await visit(bad), 400);
    checkedState = true;
    record({ rejectedState: true });
    const duplicate = `${callback}?code=${issuedCode}&state=${state}&state=wrong`;
    assert.equal(await visit(duplicate), 400);
    const result = deny ? "error=access_denied" : `code=${issuedCode}`;
    assert.equal(await visit(`${callback}?${result}&state=${state}`), deny ? 400 : 200);
  })().catch((error) => child.emit("error", error));
  return child;
};
syncBuiltinESMExports();

globalThis.fetch = async (input, options) => {
  const url = new URL(input);
  assert.equal(options.redirect, "manual");
  record({ google: url.pathname, page: url.searchParams.get("pageToken") });
  if (url.href === "https://oauth2.googleapis.com/token") {
    assert.equal(checkedState, true);
    assert.equal(options.method, "POST");
    const { code_verifier, ...fields } = Object.fromEntries(options.body);
    assert.deepEqual(fields, {
      client_id: "fake-client-id", client_secret: "fake-client-secret", code: issuedCode,
      redirect_uri: callback, grant_type: "authorization_code",
    });
    assert.equal(createHash("sha256").update(code_verifier).digest("base64url"), challenge);
    return Response.json({ access_token: "fake-access-token", refresh_token: "fake-refresh-token" });
  }
  assert.equal(options.method, "GET");
  assert.equal(options.headers.Authorization, "Bearer fake-access-token");
  if (url.origin + url.pathname === "https://mybusinessaccountmanagement.googleapis.com/v1/accounts") {
    if (url.searchParams.get("pageToken") === "accounts-next") {
      return Response.json({ accounts: [{ name: "accounts/fake-second-account-id" }] });
    }
    return Response.json({ accounts: [{ name: "accounts/fake-account-id" }], nextPageToken: "accounts-next" });
  }
  assert.equal(url.origin, "https://mybusinessbusinessinformation.googleapis.com");
  assert.equal(url.searchParams.get("readMask"), "name,title,storefrontAddress");
  if (url.pathname === "/v1/accounts/fake-account-id/locations") {
    if (url.searchParams.get("pageToken") === "locations-next") return Response.json({});
    return Response.json({ locations: [{ name: "locations/fake-other-location-id", title: "Other Venue" }],
      nextPageToken: "locations-next" });
  }
  assert.equal(url.pathname, "/v1/accounts/fake-second-account-id/locations");
  return Response.json({ locations: [{
    name: "locations/fake-location-id", title: "Test Venue", storefrontAddress: { addressLines: ["1 Test Street"] },
  }] });
};
