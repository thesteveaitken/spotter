// Activity sync for the Spotter app: copies a summary of each ride from Garmin and
// intervals.icu into Spotter's `activities` table, so the app's week strip can show
// rides done. The app calls POST .../coach/sync-activities when it opens (at most
// every few minutes), signed in as its user; nothing runs on a timer.
//
// - Who: the caller's Supabase sign-in is checked with Supabase Auth, and the user
//   must be linked to the coach login in coach_links (the Garmin and intervals.icu
//   keys are that athlete's). Anyone else gets 403.
// - How it writes: as the Spotter coach login (row-level security: linked users only),
//   in one transaction. Never with an admin key.
// - What: rides (cycling) from the active block's start on the first sync, then the last
//   14 days. A ride in both sources is one row, matched by start time (within 10 min);
//   each field comes from intervals.icu when it has it (power, arm-band heart rate,
//   MyWhoosh's distance), else Garmin. Values are never erased by a later sync; a ride
//   deleted in both sources (both lists read fine) is removed.

import { garminGet } from "./garmin.ts";
import { intervalsGet } from "./intervals.ts";
import { connect, type PostgresSource } from "./postgres.ts";

const MATCH_WINDOW_MS = 10 * 60 * 1000;
const RECENT_DAYS = 14;
const MIN_GAP_MS = 2 * 60 * 1000; // per user, while this instance is warm
const ALLOWED_ORIGINS = ["https://thesteveaitken.github.io", "http://localhost:8001"];

// One ride, as stored. Ids are text; every number is a whole number.
export interface Ride {
  sport: "ride";
  performed_on: string;   // local date, YYYY-MM-DD
  started_at: string;     // UTC, YYYY-MM-DDTHH:MM:SSZ
  name: string | null;
  indoor: boolean;
  moving_seconds: number | null;
  distance_m: number | null;
  elevation_gain_m: number | null;
  avg_hr: number | null;
  max_hr: number | null;
  calories: number | null;
  avg_power: number | null;
  normalized_power: number | null;
  training_load: number | null;
  garmin_id: string | null;
  intervals_id: string | null;
}
export const RIDE_FIELDS = [
  "sport", "performed_on", "started_at", "name", "indoor", "moving_seconds", "distance_m", "elevation_gain_m",
  "avg_hr", "max_hr", "calories", "avg_power", "normalized_power", "training_load", "garmin_id", "intervals_id",
] as const;

type Json = Record<string, unknown>;
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.round(v) : null);
const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);
const utc = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

// Garmin's list gives "2026-12-22 23:04:06" (GMT) and "2026-12-22 18:04:06" (local).
function fromGarmin(a: Json): Ride | null {
  const gmt = str(a.startTimeGMT), local = str(a.startTimeLocal);
  if (!gmt || !local || a.activityId == null) return null;
  const type = (a.activityType as Json | undefined)?.typeKey;
  return {
    sport: "ride",
    performed_on: local.slice(0, 10),
    started_at: utc(Date.parse(gmt.replace(" ", "T") + "Z")),
    name: str(a.activityName),
    indoor: type === "indoor_cycling" || type === "virtual_ride",
    moving_seconds: num(a.movingDuration) ?? num(a.duration), // indoor rides report moving time 0
    distance_m: num(a.distance),
    elevation_gain_m: num(a.elevationGain),
    avg_hr: num(a.averageHR),
    max_hr: num(a.maxHR),
    calories: num(a.calories),
    avg_power: num(a.avgPower),
    normalized_power: num(a.normPower),
    training_load: num(a.activityTrainingLoad),
    garmin_id: String(a.activityId),
    intervals_id: null,
  };
}

// intervals.icu gives start_date (UTC, with Z) and start_date_local.
function fromIntervals(a: Json): Ride | null {
  const start = str(a.start_date), local = str(a.start_date_local), id = str(a.id);
  if (!start || !local || !id) return null;
  return {
    sport: "ride",
    performed_on: local.slice(0, 10),
    started_at: utc(Date.parse(start)),
    name: str(a.name),
    indoor: a.trainer === true || a.type === "VirtualRide",
    moving_seconds: num(a.moving_time),
    distance_m: num(a.distance),
    elevation_gain_m: num(a.total_elevation_gain),
    avg_hr: num(a.average_heartrate),
    max_hr: num(a.max_heartrate),
    calories: num(a.calories),
    avg_power: num(a.icu_average_watts),
    normalized_power: num(a.icu_weighted_avg_watts),
    training_load: num(a.icu_training_load),
    garmin_id: null,
    intervals_id: id,
  };
}

// Rides only: Garmin's list is already filtered to cycling; intervals.icu types end in
// "Ride" (Ride, VirtualRide, GravelRide, ...). Strava-synced stubs carry no data: skipped.
export const isIntervalsRide = (a: Json) =>
  typeof a.type === "string" && /Ride$/.test(a.type) && !(a.source === "STRAVA" && !a.moving_time);

// One row per ride: each intervals.icu ride is paired with the nearest Garmin ride that
// started within 10 minutes (each used once); intervals.icu's values win, Garmin fills gaps.
export function mergeRides(garmin: Json[], intervals: Json[]): Ride[] {
  const g = garmin.map(fromGarmin).filter((r): r is Ride => !!r);
  const i = intervals.filter(isIntervalsRide).map(fromIntervals).filter((r): r is Ride => !!r);
  const used = new Set<Ride>();
  const out: Ride[] = [];
  for (const ir of i) {
    const t = Date.parse(ir.started_at);
    let best: Ride | null = null;
    for (const gr of g) {
      if (used.has(gr)) continue;
      const d = Math.abs(Date.parse(gr.started_at) - t);
      if (d <= MATCH_WINDOW_MS && (!best || d < Math.abs(Date.parse(best.started_at) - t))) best = gr;
    }
    if (!best) { out.push(ir); continue; }
    used.add(best);
    const merged = { ...ir } as Record<string, unknown>;
    for (const f of RIDE_FIELDS) if (merged[f] == null) merged[f] = (best as unknown as Record<string, unknown>)[f];
    merged.indoor = ir.indoor || best.indoor;
    merged.started_at = Date.parse(best.started_at) < t ? best.started_at : ir.started_at; // the earlier start
    out.push(merged as unknown as Ride);
  }
  for (const gr of g) if (!used.has(gr)) out.push(gr);
  return out;
}

// What a database needs to offer for writeRides (pg.Client does; tests use PGlite).
export interface Db { query(text: string, params?: unknown[]): Promise<{ rows: Json[] }> }

const SELECT_COLS = RIDE_FIELDS.map((f) =>
  f === "performed_on" ? "performed_on::text as performed_on"
  : f === "started_at" ? `to_char(started_at at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as started_at`
  : f).join(", ");

// Bring the user's stored rides from `oldest` on in line with `rides`. `complete` = both
// sources were read, so a stored ride in neither list was deleted upstream and goes too.
// Runs inside the caller's transaction. Returns counts.
export async function writeRides(db: Db, userId: string, oldest: string, rides: Ride[], complete: boolean) {
  const { rows } = await db.query(
    `select id, ${SELECT_COLS} from public.activities where user_id = $1 and sport = 'ride' and performed_on >= $2`,
    [userId, oldest]);
  const existing = rows as (Json & { id: string })[];
  const touched = new Set<string>();
  let added = 0, updated = 0, removed = 0;
  for (const r of rides) {
    const matches = existing.filter((e) => !touched.has(e.id) &&
      ((r.garmin_id && e.garmin_id === r.garmin_id) || (r.intervals_id && e.intervals_id === r.intervals_id)));
    if (!matches.length) {
      const cols = ["user_id", ...RIDE_FIELDS];
      await db.query(
        `insert into public.activities (${cols.join(", ")}) values (${cols.map((_, i) => `$${i + 1}`).join(", ")})`,
        [userId, ...RIDE_FIELDS.map((f) => r[f])]);
      added++;
      continue;
    }
    // A ride stored twice (once per source, before they matched) becomes one row.
    const [keep, ...extra] = matches;
    const next = Object.fromEntries(RIDE_FIELDS.map((f) => [f, r[f] ?? keep[f] ?? null]));
    for (const e of extra) for (const f of RIDE_FIELDS) if (next[f] == null && e[f] != null) next[f] = e[f];
    for (const e of extra) {
      await db.query("delete from public.activities where id = $1", [e.id]);
      touched.add(e.id);
      removed++;
    }
    touched.add(keep.id);
    if (RIDE_FIELDS.some((f) => String(next[f] ?? "") !== String(keep[f] ?? "")) || extra.length) {
      await db.query(
        `update public.activities set ${RIDE_FIELDS.map((f, i) => `${f} = $${i + 2}`).join(", ")}, synced_at = now() where id = $1`,
        [keep.id, ...RIDE_FIELDS.map((f) => next[f])]);
      updated++;
    }
  }
  if (complete) {
    for (const e of existing) {
      if (touched.has(e.id)) continue;
      await db.query("delete from public.activities where id = $1", [e.id]);
      removed++;
    }
  }
  return { added, updated, removed };
}

const ymdUtc = (ms: number) => new Date(ms).toISOString().slice(0, 10);

// Read both sources from `oldest` to tomorrow (UTC; covers any local "today").
async function readSources(oldest: string) {
  const newest = ymdUtc(Date.now() + 86_400_000);
  const [g, i] = await Promise.allSettled([
    garminGet("/activitylist-service/activities/search/activities",
      { start: 0, limit: 100, startDate: oldest, endDate: newest, activityType: "cycling" }),
    intervalsGet("/api/v1/athlete/0/activities", { oldest, newest: `${newest}T23:59:59`, limit: 100 }),
  ]);
  const list = (r: PromiseSettledResult<unknown>) => (r.status === "fulfilled" && Array.isArray(r.value) ? r.value as Json[] : []);
  const errors = [g, i].flatMap((r, k) => (r.status === "rejected" ? [`${k ? "intervals.icu" : "Garmin"}: ${(r.reason as Error)?.message}`] : []));
  return { garmin: list(g), intervals: list(i), errors, gOk: g.status === "fulfilled", iOk: i.status === "fulfilled" };
}

// ---------- The HTTP route ----------

const lastSync = new Map<string, number>();

function cors(req: Request): Record<string, string> {
  const origin = req.headers.get("origin") ?? "";
  return ALLOWED_ORIGINS.includes(origin)
    ? {
      "Access-Control-Allow-Origin": origin,
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
      Vary: "Origin",
    }
    : {};
}

// The signed-in user's id, from Supabase Auth, or null.
async function userFrom(req: Request): Promise<string | null> {
  const auth = req.headers.get("authorization") ?? "";
  const apikey = req.headers.get("apikey") ?? "";
  const url = Deno.env.get("SUPABASE_URL");
  if (!auth.startsWith("Bearer ") || !apikey || !url) return null;
  const res = await fetch(`${url}/auth/v1/user`, {
    headers: { Authorization: auth, apikey },
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) return null;
  const u = await res.json().catch(() => null);
  return typeof u?.id === "string" ? u.id : null;
}

export async function handleActivitySync(req: Request, src: PostgresSource): Promise<Response> {
  const headers = { ...cors(req), "Content-Type": "application/json" };
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers });
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(req) });
  if (req.method !== "POST") return json({ error: "Use POST." }, 405);
  if (!src.password) return json({ error: "Spotter isn't configured." }, 503);

  const userId = await userFrom(req).catch(() => null);
  if (!userId) return json({ error: "Sign in again." }, 401);
  const now = Date.now();
  if (now - (lastSync.get(userId) ?? 0) < MIN_GAP_MS) return json({ skipped: "synced moments ago" });
  lastSync.set(userId, now);

  let client;
  try {
    client = await connect(src);
    const linked = await client.query("select 1 from public.coach_links where user_id = $1", [userId]);
    if (!linked.rows.length) return json({ error: "Activity sync isn't set up for this account." }, 403);

    // First sync: from the active block's start; after that, the last two weeks.
    const have = await client.query("select 1 from public.activities where user_id = $1 limit 1", [userId]);
    let oldest = ymdUtc(now - RECENT_DAYS * 86_400_000);
    if (!have.rows.length) {
      const b = await client.query("select start_date::text as d from public.blocks where user_id = $1 and is_active", [userId]);
      if (b.rows[0]?.d && b.rows[0].d < oldest) oldest = b.rows[0].d;
    }

    const src2 = await readSources(oldest);
    if (!src2.gOk && !src2.iOk) {
      lastSync.delete(userId); // let the next open try again
      return json({ error: "Could not read Garmin or intervals.icu.", details: src2.errors }, 502);
    }
    const rides = mergeRides(src2.garmin, src2.intervals);
    await client.query("begin");
    try {
      const counts = await writeRides(client as unknown as Db, userId, oldest, rides, src2.gOk && src2.iOk);
      await client.query("commit");
      return json({ ...counts, rides: rides.length, since: oldest, ...(src2.errors.length ? { errors: src2.errors } : {}) });
    } catch (e) {
      await client.query("rollback").catch(() => {});
      throw e;
    }
  } catch (e) {
    lastSync.delete(userId);
    console.error("activity sync:", e);
    return json({ error: "Activity sync failed." }, 500);
  } finally {
    await client?.end().catch(() => {});
  }
}
