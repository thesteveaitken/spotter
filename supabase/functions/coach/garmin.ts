// Garmin data source for the coach: read-only tools over Garmin's official
// Personal API (endpoints and auth follow Garmin's own client,
// https://github.com/garmin/connect-personal-api-python):
//   POST /personalapitoken-service/personal-api/personal-api-key/token with
//   "Authorization: ApiKey <key>" returns a JWT bearer token (24 h), then
//   GET <endpoint> with "Authorization: Bearer <token>".
// The key comes from the GARMIN_PERSONAL_API_KEY secret. The bearer token is
// kept in memory, so a warm function reuses it. Replies are compacted: empty
// values dropped, long time series summarised, the whole reply capped.

import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/server";
import { day, fail, readOnly, reply } from "./reply.ts";

const BASE = (Deno.env.get("GARMIN_PERSONAL_API_BASE_URL") || "https://personal.connectapi.garmin.com").replace(/\/$/, "");
const TOKEN_PATH = "/personalapitoken-service/personal-api/personal-api-key/token";
const TIMEOUT_MS = 30_000;
const KEY_PAGE = "https://connect.garmin.com/app/settings/personalApiToken";

const base = new URL(BASE);
const baseAllowed = base.protocol === "https:" || (base.protocol === "http:" && base.hostname === "127.0.0.1"); // http only for local tests

// --- bearer token, in memory ----------------------------------------------------
let token: { value: string; expiresAt: number } | null = null;
let pending: Promise<string> | null = null; // one token request shared by parallel calls

function bearer(force = false): Promise<string> {
  if (!force && token && token.expiresAt - Date.now() > 60 * 60 * 1000) return Promise.resolve(token.value);
  if (!pending) pending = fetchToken().finally(() => { pending = null; });
  return pending;
}

async function fetchToken(): Promise<string> {
  const key = Deno.env.get("GARMIN_PERSONAL_API_KEY")?.trim();
  if (!key) throw new Error("Garmin isn't configured (no GARMIN_PERSONAL_API_KEY secret).");
  const res = await fetch(BASE + TOKEN_PATH, {
    method: "POST",
    headers: { Accept: "*/*", Authorization: `ApiKey ${key}` },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) {
    const hint = res.status === 401 || res.status === 403
      ? ` The key may have expired or been deleted: make a new one at ${KEY_PAGE} and update the secret.`
      : "";
    throw new Error(`Garmin refused the API key (${res.status}).${hint}`);
  }
  const value = (await res.text()).trim();
  let expiresAt = Date.now() + 23 * 60 * 60 * 1000; // fallback if the JWT can't be read
  try {
    const part = value.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
    const payload = JSON.parse(atob(part + "=".repeat((4 - part.length % 4) % 4)));
    if (payload.exp) expiresAt = payload.exp * 1000;
  } catch { /* keep fallback */ }
  token = { value, expiresAt };
  return value;
}

// GET a Personal API path; on 401, get a fresh token once and retry.
export async function garminGet(path: string, params: Record<string, string | number | undefined> = {}): Promise<unknown> {
  if (!baseAllowed) throw new Error(`Refusing Garmin base URL ${BASE}: HTTPS only.`);
  const url = new URL(path, BASE + "/");
  if (url.origin !== base.origin || !path.startsWith("/") || path.startsWith(TOKEN_PATH)) {
    throw new Error(`Not a Garmin Personal API path: ${path}`);
  }
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null) url.searchParams.append(k, String(v));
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
  throw new Error("Garmin kept refusing the token.");
}

const days = (a: string, b: string) => (Date.parse(b) - Date.parse(a)) / 86_400_000;

// Garmin's activity list filters by top-level type only (cycling, fitness_equipment, ...);
// a sub-type such as indoor_cycling or strength_training gets a 400. Map each type key to
// its parent (null = top level), from Garmin's own list, cached while the function is warm.
let typeParents: Map<string, string | null> | null = null;
async function parentOf(type: string): Promise<string | null> {
  if (!typeParents) {
    const list = await garminGet("/activity-service/activity/activityTypes/simple") as { key: string; parent?: string }[];
    typeParents = new Map(list.map((t) => [t.key, t.parent ?? null]));
  }
  if (!typeParents.has(type)) {
    const top = [...typeParents].filter(([, p]) => p === null).map(([k]) => k).join(", ");
    throw new Error(`Unknown Garmin activity type "${type}". Top-level types: ${top}. Sub-types are listed at /activity-service/activity/activityTypes/simple (garmin_get).`);
  }
  return typeParents.get(type)!;
}

export function registerGarmin(server: McpServer) {
  server.registerTool(
    "garmin_activities",
    {
      title: "Garmin: activities",
      description: "List Garmin activities (rides, runs, strength, etc.) between two dates, newest first, with their summaries " +
        "(duration in seconds, distance in metres, heart rate, power, calories, training effect, as Garmin provides them).",
      inputSchema: z.object({
        start_date: day, end_date: day,
        activity_type: z.string().regex(/^[a-z_0-9]+$/i).optional()
          .describe("Garmin type key: a top-level type (cycling, fitness_equipment, running) or a sub-type (indoor_cycling, strength_training; searched within the newest 100 of its parent type)"),
        limit: z.number().int().min(1).max(100).optional().describe("default 30"),
      }),
      annotations: readOnly,
    },
    async ({ start_date, end_date, activity_type, limit = 30 }) => {
      try {
        const range = { start: 0, startDate: start_date, endDate: end_date };
        const path = "/activitylist-service/activities/search/activities";
        if (!activity_type) return reply(await garminGet(path, { ...range, limit }));
        const parent = await parentOf(activity_type);
        if (parent === null) return reply(await garminGet(path, { ...range, limit, activityType: activity_type }));
        // A sub-type: ask for its parent, keep only the sub-type.
        const rows = await garminGet(path, { ...range, limit: 100, activityType: parent });
        const matching = (Array.isArray(rows) ? rows : [])
          .filter((a) => (a as { activityType?: { typeKey?: string } }).activityType?.typeKey === activity_type);
        return reply(matching.slice(0, limit));
      } catch (e) { return fail(e); }
    });

  server.registerTool(
    "garmin_activity",
    {
      title: "Garmin: activity details",
      description: "One activity's details by activityId (from garmin_activities).",
      inputSchema: z.object({ activity_id: z.string().regex(/^\d+$/), full: z.boolean().optional().describe("include long time series") }),
      annotations: readOnly,
    },
    async ({ activity_id, full = false }) => {
      try { return reply(await garminGet(`/activity-service/activity/${activity_id}`), full); }
      catch (e) { return fail(e); }
    });

  server.registerTool(
    "garmin_recovery",
    {
      title: "Garmin: daily recovery",
      description: "Daily summaries (steps, resting heart rate, stress, calories, intensity minutes) and sleep (duration; deep, light, " +
        "REM and awake time; bed and wake times) for a date range (at most 31 days). Use it to judge recovery around workouts: " +
        "sleep and the resting heart rate trend are the main signals. The athlete's current watch doesn't measure sleep score, " +
        "HRV status, Body Battery or Training Readiness, so hrv and body_battery come back empty or without values; " +
        "they are still requested in case a future watch provides them.",
      inputSchema: z.object({ start_date: day, end_date: day }),
      annotations: readOnly,
    },
    async ({ start_date, end_date }) => {
      const span = days(start_date, end_date);
      if (!(span >= 0 && span <= 30)) return fail("Use a range of 1 to 31 days, start before end.");
      const range = { startDate: start_date, endDate: end_date };
      const names = ["daily_summaries", "sleep", "hrv", "body_battery"];
      const settled = await Promise.allSettled([
        garminGet("/usersummary-service/v2/dailysummaries", range),
        garminGet("/sleep-service/sleep/dailySleepSummariesByDate", range),
        garminGet(`/hrv-service/hrv/daily/${start_date}/${end_date}`),
        garminGet("/wellness-service/wellness/bodyBattery/reports/daily", range),
      ]);
      if (settled.every((r) => r.status === "rejected")) return fail(`Garmin: ${(settled[0] as PromiseRejectedResult).reason?.message}`);
      const out: Record<string, unknown> = {};
      settled.forEach((r, i) => { out[names[i]] = r.status === "fulfilled" ? r.value : { error: (r.reason as Error)?.message }; });
      return reply(out);
    });

  server.registerTool(
    "garmin_get",
    {
      title: "Garmin: any read endpoint",
      description: "GET any Garmin Personal API endpoint, for data the other garmin_ tools don't cover. Dates are YYYY-MM-DD. Known paths:\n" +
        "/usersummary-service/stats/stress/daily/{start}/{end}; /usersummary-service/stats/steps/daily/{start}/{end}; " +
        "/weight-service/weight/range/{start}/{end}; /sleep-service/sleep/dailySleep?date=; /hrv-service/hrv/{date}; " +
        "/metrics-service/metrics/maxmet/daily/{start}/{end} (VO2 max); /biometric-service/heartRateZones/v2; " +
        "/fitnessage-service/fitnessage/v2/{date}; /wellness-service/wellness/dailyHeartRate?date=; " +
        "/activity-service/activity/{id}/workouts; /activity-service/activity/activityTypes/simple; " +
        "/wellnessactivity-service/activity/summary/range/{start}/{end}; /userprofile-service/userprofile/settings.",
      inputSchema: z.object({
        path: z.string().regex(/^\/[A-Za-z0-9_\-\/.]+$/).describe("path on the Personal API host, starting with /"),
        params: z.record(z.string(), z.union([z.string(), z.number()])).optional().describe("query parameters"),
        full: z.boolean().optional().describe("include long time series"),
      }),
      annotations: readOnly,
    },
    async ({ path, params, full = false }) => {
      if (path.includes("..")) return fail("Paths with .. aren't allowed.");
      try { return reply(await garminGet(path, params), full); }
      catch (e) { return fail(e); }
    });
}
