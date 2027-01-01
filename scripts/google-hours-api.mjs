import { setTimeout as delay } from "node:timers/promises";

export const TOKEN_URL = "https://oauth2.googleapis.com/token";
export const LOCATION_HOST = "https://mybusinessbusinessinformation.googleapis.com";
export const LOCATION_NAME = /^locations\/[A-Za-z0-9_-]+$/;

// Only published codes may appear in public logs. Error messages and unknown
// codes can include request data, even when they look like structured errors.
const oauthErrors = new Set(["invalid_request", "invalid_client", "invalid_grant",
  "unauthorized_client", "unsupported_grant_type", "invalid_scope"]);
const apiStatuses = new Set(["CANCELLED", "UNKNOWN", "INVALID_ARGUMENT", "DEADLINE_EXCEEDED",
  "NOT_FOUND", "ALREADY_EXISTS", "PERMISSION_DENIED", "RESOURCE_EXHAUSTED", "FAILED_PRECONDITION",
  "ABORTED", "OUT_OF_RANGE", "UNIMPLEMENTED", "INTERNAL", "UNAVAILABLE", "DATA_LOSS",
  "UNAUTHENTICATED"]);
const apiReasons = new Set(["ACCESS_TOKEN_EXPIRED", "ACCESS_TOKEN_SCOPE_INSUFFICIENT",
  "SERVICE_DISABLED", "RATE_LIMIT_EXCEEDED", "RESOURCE_QUOTA_EXCEEDED", "USER_PROJECT_DENIED",
  "SPECIAL_HOURS_SET_WITHOUT_REGULAR_HOURS", "INVALID_TIME_SCHEDULE", "INVALID_HOURS_VALUE",
  "OVERLAPPED_SPECIAL_HOURS", "THROTTLED",
  "badRequest", "forbidden", "invalid", "notFound", "quotaExceeded", "rateLimitExceeded",
  "userRateLimitExceeded"]);

export class GoogleHoursError extends Error {}

function responseError(operation, status, body) {
  if (operation === "Google token refresh" && body?.error === "invalid_grant" &&
      (status === 400 || status === 401)) {
    return new GoogleHoursError("Google refused the refresh token. Run scripts/setup-google-hours.mjs again.");
  }
  const error = body?.error;
  const code = oauthErrors.has(error) ? error : error?.status;
  const details = [error?.errors, error?.details].flatMap((items) => Array.isArray(items) ? items : []);
  const reasons = [error, ...details].map((item) => item?.reason).filter((reason) => apiReasons.has(reason));
  const codes = [...new Set([apiStatuses.has(code) || oauthErrors.has(code) ? code : null, ...reasons])]
    .filter(Boolean);
  return new GoogleHoursError(`${operation} failed (HTTP ${status}${codes.length ? `, ${codes.join(", ")}` : ""}).`);
}

export async function googleRequest(operation, url, options, { readJson = true } = {}) {
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const signal = AbortSignal.timeout(15_000);
    let response;
    try {
      response = await fetch(url, { ...options, signal, redirect: "manual" });
      if (response.ok && !readJson) {
        await response.body?.cancel();
        return;
      }
      if ((response.status !== 429 && response.status < 500) || attempt === 3) {
        const body = await response.json().catch((error) => {
          if (signal.aborted) throw error;
          return null;
        });
        if (!response.ok) throw responseError(operation, response.status, body);
        if (!body || typeof body !== "object" || Array.isArray(body)) {
          throw new GoogleHoursError(`${operation} returned an invalid response.`);
        }
        return body;
      }
      await response.body?.cancel();
    } catch (error) {
      if (error instanceof GoogleHoursError) throw error;
      if (!signal.aborted && error?.name !== "TimeoutError") {
        throw new GoogleHoursError(`${operation} could not reach Google.`);
      }
      if (attempt === 3) {
        const status = response && !response.ok ? ` (HTTP ${response.status})` : "";
        throw new GoogleHoursError(`${operation} timed out${status}.`);
      }
    }
    await delay(250 * 2 ** (attempt - 1));
  }
}

export function requestToken(operation, fields) {
  return googleRequest(operation, TOKEN_URL, {
    method: "POST",
    body: new URLSearchParams(fields),
  });
}
