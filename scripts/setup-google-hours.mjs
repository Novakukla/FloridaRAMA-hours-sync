import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { readFileSync, realpathSync } from "node:fs";
import { createServer } from "node:http";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { GoogleHoursError, googleRequest, LOCATION_HOST, LOCATION_NAME, requestToken } from "./google-hours-api.mjs";

const GITHUB_REPO = "Novakukla/FloridaRAMA-hours-sync";
const ENVIRONMENT = "google-maps";
const REPO_ROOT = fileURLToPath(new URL("../", import.meta.url));
const SCOPE = "https://www.googleapis.com/auth/business.manage";

function insideRepo(path) {
  const fromRoot = relative(REPO_ROOT, path);
  return !isAbsolute(fromRoot) && fromRoot !== ".." && !fromRoot.startsWith(`..${sep}`);
}

function readOAuthClient(path) {
  if (!path) throw new GoogleHoursError("Usage: node scripts/setup-google-hours.mjs <desktop OAuth client file>");
  if (insideRepo(resolve(path))) {
    throw new GoogleHoursError("Move the OAuth client file outside the checkout before running setup.");
  }
  const canonicalPath = realpathSync(path);
  if (insideRepo(canonicalPath)) {
    throw new GoogleHoursError("Move the OAuth client file outside the checkout before running setup.");
  }
  const { installed } = JSON.parse(readFileSync(canonicalPath, "utf8"));
  if (typeof installed?.client_id !== "string" || !installed.client_id ||
      typeof installed?.client_secret !== "string" || !installed.client_secret) {
    throw new GoogleHoursError("Use the downloaded OAuth client file for a Google Desktop app.");
  }
  return { client_id: installed.client_id, client_secret: installed.client_secret };
}

function gh(args, input) {
  return execFileSync("gh", args, {
    input, encoding: "utf8", windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, GH_DEBUG: "", GH_PROMPT_DISABLED: "1" },
  });
}

function requireMainOnlyEnvironment() {
  const endpoint = `repos/${GITHUB_REPO}/environments/${ENVIRONMENT}`;
  const read = (path) => JSON.parse(gh(["api", "--hostname", "github.com", path]));
  try {
    const policy = read(endpoint).deployment_branch_policy;
    if (policy?.custom_branch_policies === true && policy.protected_branches === false) {
      const { total_count, branch_policies } = read(`${endpoint}/deployment-branch-policies`);
      if (total_count === 1 && branch_policies?.length === 1 &&
          branch_policies[0].name === "main" && branch_policies[0].type === "branch") {
        return;
      }
    }
  } catch {
    // Suppress gh output, including authentication and transport errors.
  }
  throw new GoogleHoursError("Use authenticated gh and configure google-maps with only the main branch before setup.");
}

function openLogin(url) {
  // Launch the default browser directly, without a shell interpreting the URL.
  const command = process.platform === "win32" ? "rundll32.exe" :
    process.platform === "darwin" ? "open" : "xdg-open";
  const args = process.platform === "win32" ? ["url.dll,FileProtocolHandler", url] : [url];
  return spawn(command, args, { stdio: "ignore", windowsHide: true });
}

async function authorize(client_id) {
  const state = randomBytes(32).toString("base64url");
  const code_verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(code_verifier).digest("base64url");
  const server = createServer();
  let timer;
  try {
    await once(server.listen(0, "127.0.0.1"), "listening");
    const host = `127.0.0.1:${server.address().port}`;
    const redirect_uri = `http://${host}`;
    const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
    url.search = new URLSearchParams({
      client_id, redirect_uri, response_type: "code", scope: SCOPE, access_type: "offline",
      prompt: "consent", state, code_challenge: challenge, code_challenge_method: "S256",
    });

    const code = await new Promise((accept, reject) => {
      timer = setTimeout(() => reject(new GoogleHoursError("Google login timed out.")), 300_000);
      server.on("error", reject);
      server.on("request", (request, response) => {
        let callback;
        try {
          callback = new URL(request.url, redirect_uri);
        } catch {
          // Treat a malformed request like any other invalid callback.
        }
        const states = callback?.searchParams.getAll("state");
        const codes = callback?.searchParams.getAll("code");
        const valid = request.method === "GET" && request.headers.host === host &&
          callback?.origin === redirect_uri && callback.pathname === "/" &&
          states.length === 1 && states[0] === state;
        const authorized = valid && !callback.searchParams.has("error") && codes.length === 1 && codes[0];
        response.writeHead(authorized ? 200 : 400, {
          "Content-Type": "text/plain; charset=utf-8",
          "Cache-Control": "no-store",
          "Referrer-Policy": "no-referrer",
          Connection: "close",
        });
        response.end(authorized ? "Authorization received. Return to your terminal." : "Authorization was not accepted.");
        if (authorized) accept(codes[0]);
        else if (valid && callback.searchParams.has("error")) {
          reject(new GoogleHoursError("Google authorization was denied."));
        }
      });
      const browser = openLogin(url.href);
      const browserError = () => reject(new GoogleHoursError("Could not open the default browser."));
      browser.once("error", browserError);
      browser.once("exit", (status) => {
        if (status !== 0) browserError();
      });
    });
    return { code, code_verifier, redirect_uri };
  } finally {
    clearTimeout(timer);
    server.close();
  }
}

async function listPages(url, field, headers) {
  const items = [];
  const seenTokens = new Set();
  do {
    const page = await googleRequest("Google setup listing", url, { method: "GET", headers });
    if (page[field] !== undefined && !Array.isArray(page[field])) {
      throw new GoogleHoursError("Google returned an invalid setup listing.");
    }
    items.push(...(page[field] ?? []));
    const token = page.nextPageToken;
    if (!token) break;
    if (typeof token !== "string" || seenTokens.has(token)) {
      throw new GoogleHoursError("Google returned invalid setup pagination.");
    }
    seenTokens.add(token);
    url.searchParams.set("pageToken", token);
  } while (true);
  return items;
}

async function chooseLocation(accessToken) {
  const headers = { Authorization: `Bearer ${accessToken}` };
  const accounts = await listPages(new URL("https://mybusinessaccountmanagement.googleapis.com/v1/accounts"), "accounts", headers);
  const locations = new Map();
  for (const { name } of accounts) {
    if (!/^accounts\/[A-Za-z0-9_-]+$/.test(name)) throw new GoogleHoursError("Google returned an invalid account.");
    const url = new URL(`${LOCATION_HOST}/v1/${name}/locations?readMask=name,title,storefrontAddress`);
    for (const location of await listPages(url, "locations", headers)) {
      if (!LOCATION_NAME.test(location.name)) throw new GoogleHoursError("Google returned an invalid location.");
      locations.set(location.name, location);
    }
  }
  const choices = [...locations.values()];
  if (!choices.length) throw new GoogleHoursError("Google returned no managed locations.");
  for (const [index, { title, storefrontAddress }] of choices.entries()) {
    const address = storefrontAddress?.addressLines?.join(" ");
    const label = [title || "Unnamed listing", address].filter(Boolean).join(", ");
    // The selector displays public listing labels on Nova's local terminal.
    console.log(`${index + 1}. ${label.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ")}`);
  }
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = (await prompt.question("Choose a location number: ")).trim();
    const choice = /^[1-9]\d*$/.test(answer) ? choices[Number(answer) - 1] : null;
    if (!choice) throw new GoogleHoursError("No valid location was selected.");
    return choice.name;
  } finally {
    prompt.close();
  }
}

async function main() {
  const client = readOAuthClient(process.argv[2]);
  requireMainOnlyEnvironment();
  const authorization = await authorize(client.client_id);
  const token = await requestToken("Google authorization", { ...client, ...authorization, grant_type: "authorization_code" });
  if (typeof token.refresh_token !== "string" || !token.refresh_token ||
      typeof token.access_token !== "string" || !token.access_token) {
    throw new GoogleHoursError("Google did not return the required OAuth tokens.");
  }
  const location = await chooseLocation(token.access_token);
  requireMainOnlyEnvironment();
  try {
    for (const [name, value] of Object.entries({
      GOOGLE_HOURS_CLIENT_ID: client.client_id,
      GOOGLE_HOURS_CLIENT_SECRET: client.client_secret,
      GOOGLE_HOURS_REFRESH_TOKEN: token.refresh_token,
      GOOGLE_HOURS_LOCATION: location,
    })) {
      gh(["secret", "set", name, "--env", ENVIRONMENT, "--repo", `github.com/${GITHUB_REPO}`], value);
    }
  } catch {
    throw new GoogleHoursError("Could not save all Google hours environment secrets. Run setup again before enabling sync.");
  }
  console.log("Google hours environment secrets saved.");
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  main().catch((error) => {
    console.error(error instanceof GoogleHoursError ? error.message : "Google hours setup failed.");
    process.exitCode = 1;
  });
}
