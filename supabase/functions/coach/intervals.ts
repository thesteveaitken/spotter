// intervals.icu data source for the coach: read-only tools over intervals.icu's
// API (https://intervals.icu/api/v1/docs). MyWhoosh uploads indoor rides there
// with power, cadence and heart rate; Kinetic rides are uploaded by hand as .FIT.
// Auth: HTTP Basic, username "API_KEY", password = the athlete's personal key
// (INTERVALS_API_KEY secret; intervals.icu Settings -> Developer Settings).
// Athlete id 0 means "the key's own athlete", so no id is configured.
// The key can't be scoped to read only, so this module is: GET only, and only
// paths under /api/v1/. Secret-looking fields (the athlete record includes the
// API key itself) are removed from every reply.

import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/server";
import { day, fail, readOnly, reply } from "./reply.ts";

const BASE = (Deno.env.get("INTERVALS_API_BASE_URL") || "https://intervals.icu").replace(/\/$/, "");
const TIMEOUT_MS = 30_000;
const KEY_PAGE = "https://intervals.icu/settings (Developer Settings)";

const base = new URL(BASE);
const baseAllowed = base.protocol === "https:" || (base.protocol === "http:" && base.hostname === "127.0.0.1"); // http only for local tests

const SECRET_FIELD = /api_?key|token|secret|password/i;

function scrub(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(scrub);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) if (!SECRET_FIELD.test(k)) out[k] = scrub(v);
    return out;
  }
  return value;
}

export async function intervalsGet(path: string, params: Record<string, string | number | boolean | undefined> = {}): Promise<unknown> {
  if (!baseAllowed) throw new Error(`Refusing intervals.icu base URL ${BASE}: HTTPS only.`);
  const key = Deno.env.get("INTERVALS_API_KEY")?.trim();
  if (!key) throw new Error("intervals.icu isn't configured (no INTERVALS_API_KEY secret).");
  if (!path.startsWith("/api/v1/") || path.includes("..")) throw new Error(`Not an intervals.icu API path: ${path}`);
  const url = new URL(path, BASE + "/");
  if (url.origin !== base.origin) throw new Error(`Not an intervals.icu API path: ${path}`);
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null) url.searchParams.append(k, String(v));
  const res = await fetch(url, {
    method: "GET",
    headers: {
      Accept: "application/json",
      Authorization: "Basic " + btoa(`API_KEY:${key}`),
      "User-Agent": "coach-connector/1.0",
    },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (res.status === 401 || res.status === 403) {
    throw new Error(`intervals.icu refused the API key (${res.status}). It may have been replaced: make a new one at ${KEY_PAGE} and update the secret.`);
  }
  if (res.status === 429) {
    const wait = res.headers.get("retry-after");
    throw new Error(`intervals.icu's rate limit was reached${wait ? ` (retry after ${wait} s)` : ""}. Try again later, with fewer or narrower requests.`);
  }
  if (!res.ok) throw new Error(`intervals.icu returned ${res.status} for ${url.pathname}: ${(await res.text()).slice(0, 300)}`);
  const body = await res.text();
  return scrub(body ? JSON.parse(body) : null);
}

// The fields of an activity worth listing; the full record has ~150.
const SUMMARY_FIELDS = [
  "id", "start_date_local", "type", "name", "source", "device_name", "external_id", "trainer",
  "moving_time", "elapsed_time", "distance", "total_elevation_gain",
  "icu_average_watts", "icu_weighted_avg_watts", "icu_ftp", "icu_intensity", "icu_training_load",
  "icu_variability_index", "icu_efficiency_factor", "decoupling", "icu_joules",
  "average_heartrate", "max_heartrate", "average_cadence", "calories", "_note",
];
const pick = (a: Record<string, unknown>) => Object.fromEntries(SUMMARY_FIELDS.filter((f) => f in a).map((f) => [f, a[f]]));

// A stream as averages over buckets of `seconds`, plus its min/max/mean.
function downsample(stream: Record<string, unknown>, seconds: number) {
  const data = stream.data;
  if (!Array.isArray(data) || !data.every((v) => v === null || typeof v === "number")) return stream;
  const nums = data.filter((v): v is number => typeof v === "number");
  const round = (n: number) => Math.round(n * 10) / 10;
  const buckets: (number | null)[] = [];
  for (let i = 0; i < data.length; i += seconds) {
    const chunk = data.slice(i, i + seconds).filter((v): v is number => typeof v === "number");
    buckets.push(chunk.length ? round(chunk.reduce((a, b) => a + b, 0) / chunk.length) : null);
  }
  const { data: _data, data2: _data2, ...rest } = stream;
  return {
    ...rest,
    points: data.length,
    min: nums.length ? Math.min(...nums) : null,
    max: nums.length ? Math.max(...nums) : null,
    mean: nums.length ? round(nums.reduce((a, b) => a + b, 0) / nums.length) : null,
    [`avg_per_${seconds}s`]: buckets,
  };
}

const activityId = z.string().regex(/^[A-Za-z0-9_]+$/).describe("activity id from intervals_activities, e.g. i12345678");
const SAME_RIDE = "Indoor rides: the Garmin watch records them (garmin_activities) and MyWhoosh, or a hand-uploaded Kinetic .FIT, sends them here. " +
  "A ride in both is one ride: match by start time and never count it twice. For the ride itself use intervals.icu: power, cadence, intervals, " +
  "training load, and heart rate (from an arm-band sensor, more accurate than the watch's wrist reading in Garmin). Use Garmin for recovery " +
  "(sleep, HRV, Body Battery) and its training status. Only here: the watch wasn't started; count the ride (Garmin's load is missing it). " +
  "Only in Garmin: not uploaded here; count it with Garmin's time and wrist heart rate, no power. Indoor distance and elevation are virtual " +
  "or estimated: judge rides by power, heart rate and time. Power on this bike (Bowflex) is calculated by the bike, consistent ride to ride but not lab-exact.";

export function registerIntervals(server: McpServer) {
  server.registerTool(
    "intervals_activities",
    {
      title: "intervals.icu: activities",
      description: "List rides (and any other activities) on intervals.icu between two dates, newest first. Indoor rides arrive from MyWhoosh automatically; " +
        "Kinetic rides only when uploaded by hand. Each has times in seconds, distance in metres, power in watts (icu_average_watts, " +
        "icu_weighted_avg_watts = normalised power), icu_ftp, icu_intensity, icu_training_load, heart rate, cadence and source. " +
        "Activities synced from Strava come back as empty stubs (source STRAVA): the API can't share them. " + SAME_RIDE,
      inputSchema: z.object({
        start_date: day, end_date: day,
        limit: z.number().int().min(1).max(100).optional().describe("default 30"),
        all_fields: z.boolean().optional().describe("every field intervals.icu has, instead of the summary"),
      }),
      annotations: readOnly,
    },
    async ({ start_date, end_date, limit = 30, all_fields = false }) => {
      try {
        const list = await intervalsGet("/api/v1/athlete/0/activities", { oldest: start_date, newest: `${end_date}T23:59:59`, limit });
        const rows = Array.isArray(list) ? list : [];
        return reply(all_fields ? rows : rows.map((a) => pick(a as Record<string, unknown>)));
      } catch (e) { return fail(e); }
    });

  server.registerTool(
    "intervals_activity",
    {
      title: "intervals.icu: activity details",
      description: "One activity's full record with its intervals (work and rest segments with average power, heart rate, cadence, zone), " +
        "power and heart-rate zone times. " + SAME_RIDE,
      inputSchema: z.object({ activity_id: activityId, full: z.boolean().optional().describe("include long arrays") }),
      annotations: readOnly,
    },
    async ({ activity_id, full = false }) => {
      try { return reply(await intervalsGet(`/api/v1/activity/${activity_id}`, { intervals: true }), full); }
      catch (e) { return fail(e); }
    });

  server.registerTool(
    "intervals_streams",
    {
      title: "intervals.icu: activity streams",
      description: "An activity's second-by-second data (e.g. watts, heartrate, cadence), each stream summarised as min/max/mean and " +
        "averages per `resolution_seconds` (default 60). full: true returns the raw seconds (long).",
      inputSchema: z.object({
        activity_id: activityId,
        types: z.array(z.string().regex(/^[a-z_0-9]+$/)).optional().describe("stream names; default watts, heartrate, cadence"),
        resolution_seconds: z.number().int().min(5).max(600).optional(),
        full: z.boolean().optional(),
      }),
      annotations: readOnly,
    },
    async ({ activity_id, types = ["watts", "heartrate", "cadence"], resolution_seconds = 60, full = false }) => {
      try {
        const streams = await intervalsGet(`/api/v1/activity/${activity_id}/streams`, { types: types.join(",") });
        if (full || !Array.isArray(streams)) return reply(streams, true);
        return reply(streams.map((s) => downsample(s as Record<string, unknown>, resolution_seconds)), true);
      } catch (e) { return fail(e); }
    });

  server.registerTool(
    "intervals_get",
    {
      title: "intervals.icu: any read endpoint",
      description: "GET any intervals.icu API path (read only), for data the other intervals_ tools don't cover. Athlete id 0 = this athlete. Known paths:\n" +
        "/api/v1/athlete/0 (profile with sportSettings: FTP, zones); /api/v1/athlete/0/sport-settings/Ride; " +
        "/api/v1/athlete/0/wellness?oldest=&newest= (fitness ctl, fatigue atl, form); " +
        "/api/v1/athlete/0/activity-power-curves?oldest=&newest=&type=Ride; /api/v1/activity/{id}/intervals; " +
        "/api/v1/athlete/0/athlete-summary.",
      inputSchema: z.object({
        path: z.string().regex(/^\/api\/v1\/[A-Za-z0-9_\-\/.]+$/).describe("path starting with /api/v1/"),
        params: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional().describe("query parameters"),
        full: z.boolean().optional().describe("include long arrays"),
      }),
      annotations: readOnly,
    },
    async ({ path, params, full = false }) => {
      if (path.includes("..")) return fail("Paths with .. aren't allowed.");
      try { return reply(await intervalsGet(path, params), full); }
      catch (e) { return fail(e); }
    });
}
