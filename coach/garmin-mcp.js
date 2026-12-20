#!/usr/bin/env node
// Garmin connector for the coach: an MCP server that Claude Desktop starts, so
// the coach chat can read Steve's Garmin data (rides, sleep, HRV, Body Battery,
// daily summaries) through Garmin's official Personal API. Read only: the API
// has no writes, and this file only sends GET requests to Garmin's host.
//
// Endpoints and auth follow Garmin's official client:
// https://github.com/garmin/connect-personal-api-python
//   POST /personalapitoken-service/personal-api/personal-api-key/token
//        with "Authorization: ApiKey <key>" returns a JWT bearer token (24 h),
//   then GET <endpoint> with "Authorization: Bearer <token>".
//
// The API key is read from GARMIN_PERSONAL_API_KEY, else from
// ~/.config/garmin/connect-personal-api-key (Garmin's default; chmod 600).
// The bearer token is kept in memory only.
//
// Tools: activities, activity, recovery, get (any other read endpoint).
// Responses are compacted: empty values dropped, long time series replaced by
// a note, and the whole reply capped, so raw Garmin data can't flood the chat.

import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

const BASE = (process.env.GARMIN_PERSONAL_API_BASE_URL || "https://personal.connectapi.garmin.com").replace(/\/$/, "");
const TOKEN_PATH = "/personalapitoken-service/personal-api/personal-api-key/token";
const KEY_FILE = join(homedir(), ".config/garmin/connect-personal-api-key");
const MAX_CHARS = 60_000;   // per reply
const MAX_ARRAY = 60;       // longer arrays (time series) are summarised unless full: true
const TIMEOUT_MS = 30_000;

const log = (...a) => console.error("[garmin-mcp]", ...a); // stdout is the MCP channel

// Only Garmin's HTTPS host; plain http only for a local test server.
const base = new URL(BASE);
if (base.protocol !== "https:" && !(base.protocol === "http:" && base.hostname === "127.0.0.1")) {
  log(`Refusing base URL ${BASE}: HTTPS only.`);
  process.exit(1);
}

function apiKey() {
  const env = process.env.GARMIN_PERSONAL_API_KEY?.trim();
  if (env) return env;
  let key;
  try {
    key = readFileSync(KEY_FILE, "utf8").trim();
  } catch {
    throw new Error(`No Garmin API key: create ${KEY_FILE} (only the key) or set GARMIN_PERSONAL_API_KEY. Keys are made at https://connect.garmin.com/app/settings/personalApiToken`);
  }
  if (!key) throw new Error(`${KEY_FILE} is empty.`);
  if (statSync(KEY_FILE).mode & 0o077) log(`Warning: ${KEY_FILE} is readable by other users; run chmod 600 on it.`);
  return key;
}

// --- bearer token, in memory ------------------------------------------------
let token = null;    // { value, expiresAt (ms) }
let pending = null;  // a token request in flight, shared by parallel calls

function bearer(force = false) {
  if (!force && token && token.expiresAt - Date.now() > 60 * 60 * 1000) return Promise.resolve(token.value);
  if (!pending) pending = fetchToken().finally(() => { pending = null; });
  return pending;
}

async function fetchToken() {
  const res = await fetch(BASE + TOKEN_PATH, {
    method: "POST",
    headers: { Accept: "*/*", Authorization: `ApiKey ${apiKey()}` },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) {
    const hint = res.status === 401 || res.status === 403
      ? " The key may have expired or been deleted: make a new one at https://connect.garmin.com/app/settings/personalApiToken"
      : "";
    throw new Error(`Garmin refused the API key (${res.status}).${hint}`);
  }
  const value = (await res.text()).trim();
  let expiresAt = Date.now() + 23 * 60 * 60 * 1000; // fallback if the JWT can't be read
  try {
    const payload = JSON.parse(Buffer.from(value.split(".")[1], "base64url").toString());
    if (payload.exp) expiresAt = payload.exp * 1000;
  } catch { /* keep fallback */ }
  token = { value, expiresAt };
  return value;
}

// GET a Personal API path; on 401, get a fresh token once and retry.
async function garminGet(path, params = {}) {
  const url = new URL(path, BASE + "/");
  if (url.origin !== base.origin || !path.startsWith("/") || path.startsWith(TOKEN_PATH)) {
    throw new Error(`Not a Garmin Personal API path: ${path}`);
  }
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null) continue;
    for (const item of [].concat(v)) url.searchParams.append(k, String(item));
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    const res = await fetch(url, {
      headers: { Accept: "application/json", Authorization: `Bearer ${await bearer(attempt > 0)}` },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (res.status === 401 && attempt === 0) continue;
    if (res.status === 429) throw new Error("Garmin's rate limit was reached. Try again later, with fewer or narrower requests.");
    if (!res.ok) throw new Error(`Garmin returned ${res.status} for ${url.pathname}: ${(await res.text()).slice(0, 300)}`);
    const body = await res.text();
    return body ? JSON.parse(body) : null;
  }
}

// --- compacting -----------------------------------------------------------------
function compact(value, full = false) {
  if (Array.isArray(value)) {
    const items = value.map((v) => compact(v, full)).filter((v) => v !== undefined);
    if (!full && items.length > MAX_ARRAY) {
      return { omitted: `${items.length} items (a time series); ask with full: true to include them`, first: items[0], last: items[items.length - 1] };
    }
    return items.length ? items : undefined;
  }
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      const c = compact(v, full);
      if (c !== undefined) out[k] = c;
    }
    return Object.keys(out).length ? out : undefined;
  }
  return value === null || value === "" ? undefined : value;
}

function reply(data, full = false) {
  let s = JSON.stringify(compact(data, full) ?? null);
  if (s.length > MAX_CHARS) {
    s = s.slice(0, MAX_CHARS) + `\n[cut at ${MAX_CHARS} characters of ${s.length}: narrow the date range or the request]`;
  }
  return { content: [{ type: "text", text: s }] };
}
const fail = (e) => ({ content: [{ type: "text", text: String(e.message || e) }], isError: true });

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "YYYY-MM-DD");
const days = (a, b) => (Date.parse(b) - Date.parse(a)) / 86_400_000;

// --- tools ----------------------------------------------------------------------
const server = new McpServer({ name: "garmin", version: "1.0.0" });
const readOnly = { readOnlyHint: true, openWorldHint: true };

server.registerTool(
  "activities",
  {
    title: "Garmin activities",
    description: "List Garmin activities (rides, runs, strength, etc.) between two dates, newest first, with their summaries " +
      "(duration in seconds, distance in metres, heart rate, power, calories, training effect, as Garmin provides them).",
    inputSchema: {
      start_date: day, end_date: day,
      activity_type: z.string().optional().describe("Garmin type key, e.g. cycling, running, strength_training"),
      limit: z.number().int().min(1).max(100).optional().describe("default 30"),
    },
    annotations: readOnly,
  },
  async ({ start_date, end_date, activity_type, limit = 30 }) => {
    try {
      return reply(await garminGet("/activitylist-service/activities/search/activities",
        { start: 0, limit, startDate: start_date, endDate: end_date, activityType: activity_type }));
    } catch (e) { return fail(e); }
  });

server.registerTool(
  "activity",
  {
    title: "Garmin activity details",
    description: "One activity's details by activityId (from the activities tool).",
    inputSchema: { activity_id: z.string().regex(/^\d+$/), full: z.boolean().optional().describe("include long time series") },
    annotations: readOnly,
  },
  async ({ activity_id, full = false }) => {
    try { return reply(await garminGet(`/activity-service/activity/${activity_id}`), full); }
    catch (e) { return fail(e); }
  });

server.registerTool(
  "recovery",
  {
    title: "Garmin daily recovery",
    description: "Daily summaries (steps, resting heart rate, stress, calories), sleep, HRV and Body Battery for a date range " +
      "(at most 31 days). Use it to judge readiness and recovery around workouts.",
    inputSchema: { start_date: day, end_date: day },
    annotations: readOnly,
  },
  async ({ start_date, end_date }) => {
    if (days(start_date, end_date) < 0 || days(start_date, end_date) > 30) return fail("Use a range of 1 to 31 days, start before end.");
    const range = { startDate: start_date, endDate: end_date };
    const names = ["daily_summaries", "sleep", "hrv", "body_battery"];
    const settled = await Promise.allSettled([
      garminGet("/usersummary-service/v2/dailysummaries", range),
      garminGet("/sleep-service/sleep/dailySleepSummariesByDate", range),
      garminGet(`/hrv-service/hrv/daily/${start_date}/${end_date}`),
      garminGet("/wellness-service/wellness/bodyBattery/reports/daily", range),
    ]);
    const out = {};
    settled.forEach((r, i) => { out[names[i]] = r.status === "fulfilled" ? r.value : { error: r.reason.message }; });
    if (settled.every((r) => r.status === "rejected")) return fail(`Garmin: ${settled[0].reason.message}`);
    return reply(out);
  });

server.registerTool(
  "get",
  {
    title: "Garmin Personal API (read)",
    description: "GET any Garmin Personal API endpoint, for data the other tools don't cover. Dates are YYYY-MM-DD. Known paths:\n" +
      "/usersummary-service/stats/stress/daily/{start}/{end}; /usersummary-service/stats/steps/daily/{start}/{end}; " +
      "/weight-service/weight/range/{start}/{end}; /sleep-service/sleep/dailySleep?date=; /hrv-service/hrv/{date}; " +
      "/metrics-service/metrics/maxmet/daily/{start}/{end} (VO2 max); /biometric-service/heartRateZones/v2; " +
      "/fitnessage-service/fitnessage/v2/{date}; /wellness-service/wellness/dailyHeartRate?date=; " +
      "/activity-service/activity/{id}/workouts; /activity-service/activity/activityTypes/simple; " +
      "/wellnessactivity-service/activity/summary/range/{start}/{end}; /userprofile-service/userprofile/settings.",
    inputSchema: {
      path: z.string().regex(/^\/[A-Za-z0-9_\-\/.]+$/).describe("path on the Personal API host, starting with /"),
      params: z.record(z.string(), z.union([z.string(), z.number()])).optional().describe("query parameters"),
      full: z.boolean().optional().describe("include long time series"),
    },
    annotations: readOnly,
  },
  async ({ path, params, full = false }) => {
    if (path.includes("..")) return fail("Paths with .. aren't allowed.");
    try { return reply(await garminGet(path, params), full); }
    catch (e) { return fail(e); }
  });

process.stdin.on("close", () => process.exit(0));
await server.connect(new StdioServerTransport());
log("ready");
