// The coach connector: one online MCP server (a Supabase Edge Function in
// Spotter's project) that the coach Project on claude.ai uses to read Garmin,
// CalTal, Spotter and intervals.icu, and to write Spotter's plan and CalTal's food log. Each data source is a module
// that registers its own tools; add a source by adding a module and its secrets.
//
// Access: every request must carry the connector's secret,
//   Authorization: Bearer <COACH_MCP_TOKEN>
// (set as a request header in the claude.ai connector). What the coach may do
// once in is decided by each source: the Postgres "coach" logins' row-level
// security (supabase/coach_role.sql here and in CalTal), Garmin's read-only API,
// and the intervals.icu module (GET only: its key can't be scoped).
//
// One other route: POST .../coach/sync-activities, called by the Spotter app (signed
// in as its user, not with the connector's secret) to copy ride summaries into
// Spotter's activities table. See activities.ts.
//
// Secrets (supabase secrets set ...): COACH_MCP_TOKEN, SPOTTER_COACH_PASSWORD,
// CALTAL_COACH_PASSWORD, CALTAL_PG_HOST, GARMIN_PERSONAL_API_KEY, INTERVALS_API_KEY.
// Deploy with JWT verification off (the function checks its own secret):
//   supabase functions deploy coach --no-verify-jwt

import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { registerPostgres } from "./postgres.ts";
import { registerCaltalFoods } from "./caltal.ts";
import { registerGarmin } from "./garmin.ts";
import { registerIntervals } from "./intervals.ts";
import { handleActivitySync } from "./activities.ts";

// Trimmed: a secret pasted with a trailing newline (e.g. from `... | pbcopy`) must still match.
const env = (k: string) => (Deno.env.get(k) ?? "").trim();

const SPOTTER_CONVENTIONS = `Spotter conventions:
- Units: weights in pounds (weight_lbs is per dumbbell for dumbbell work; null = bodyweight); times in seconds.
- exercises.measure 'time': planned rep_min/rep_max are seconds and sets log duration_seconds; 'reps': sets log reps.
- planned_sessions.day_of_week is ISO (1 = Mon ... 7 = Sun); null = floating/optional.
- planned_sessions.kind: 'strength' (planned exercises, logged in Spotter) or 'ride' (a planned ride: no planned exercises; put the target in notes, e.g. '60 min easy, zone 2'; recorded on the watch, not in Spotter). The app shows rides in its week calendar and never marks them done or missed.
- One week only: never edit the repeating plan for a holiday, trip or one-off. Use session_week_changes (one row per planned_session_id and week_start; week_start is that week's Monday): day_of_week = the ISO day it moves to that week, or is_skipped = true (not counted as missed), and/or notes = replaces its notes that week. To change a week again, update its row; delete the row to undo. An extra session for one week is a planned_sessions row with only_week = that Monday and a day_of_week (copy the planned_exercises for an extra workout); to cancel one, mark it skipped that week. A change stays within its Monday-Sunday week: a workout counts for the week it is done in. Leave past weeks' rows alone, except to correct the record.
- sessions.performed_on is the athlete's local date. shoulder_pain (0-10) and session_rpe (1-10) null = workout not finished.
- sets.is_warmup = true rows are warm-ups (excluded from progression). planned_exercises.warmups = [{pct, reps, rest}], pct of the day's working weight.
- exercises.per_side true = reps (and weight) are per arm or leg, shown in the app as "reps / leg"; false = reps are the total. exercises.dumbbells = how many are held at once (1 or 2; null if not a dumbbell exercise); weight_lbs is always one dumbbell's weight. exercises.gear = other equipment it needs (e.g. {bench}); how_to = two or three plain sentences on doing it. The app uses these for its labels, equipment list and details sheet: set them all when adding an exercise.
- Standard exercises have user_id null (read only); you may add exercises with the athlete's user_id.
- Inserts must set user_id explicitly: (select user_id from public.coach_links) when one athlete is linked.
- One active block per user: set the old block's is_active = false before adding a new active one. Blocks and planned sessions can't be deleted; planned exercises can be deleted only if no sets were logged against them.
- sessions and sets are read only. Preview plan changes with dry_run: true before committing.
- activities: ride summaries copied from Garmin and intervals.icu by the app's sync (one row per ride; values from intervals.icu when it has them, else Garmin; distance_m and elevation_gain_m in metres, moving_seconds, avg_power/normalized_power in watts). The app shows them; for analysis prefer the intervals_ and garmin_ tools, which have more detail. Don't write to this table: the sync owns it.
- Strength workouts are usually also recorded on the Garmin watch (garmin_activities, activity_type strength_training): one workout, matched by start time (sessions.started_at); never count it twice. Sets, loads and reps from Spotter; heart rate and calories from Garmin. A Garmin strength session with no Spotter match was done outside the app (e.g. a mobility or hip routine); a Spotter session with no Garmin match just wasn't recorded on the watch.`;

const CALTAL_CONVENTIONS = `CalTal conventions (caltal_sql is read only; log and correct food with the other caltal_ tools):
- foods: saved foods, amounts per serving, the serving described in the name. owner_id null = standard (shared, can't be changed). notes: optional details.
- favourites: the athlete's favourite foods.
- log_entries: one row per food logged (food_id null = a one-off; food_name is as it was when logged); calories, protein, carbs, fat (g), alcohol (standard drinks), fluid_ml and creatine_g are totals for the entry (serving x quantity). date is the athlete's local date; eaten_at is when it was eaten (null for older imported entries).
- daily_totals: per-day sums of log_entries (calories, protein, carbs, fat, alcohol, fluid_ml, creatine_g, entries).
- goals: one row per user; calories is a ceiling; null = no goal. weight_kg is a goal weight.
- daily_metrics: one row per day with a weigh-in, a waist measurement or both (either may be null). weight_kg (always kg; 1 kg = 2.2046 lb); source manual/import/shortcut says where the weight came from.
- waist_cm: waist at the navel, in cm (1 in = 2.54 cm), measured about once a week in the morning with the weigh-in. It's the main measure of the first goal (a flatter stomach): on a slow cut, weight can stall while the waist shrinks. Expect about 0.5-1 cm a month; judge the trend over 3-4 weeks, not week to week (readings vary by about 0.5 cm).`;

// Spotter's coach login: the coach's tools, and the app's activity sync.
const SPOTTER = {
  name: "spotter",
  label: "Spotter (training plan and workout log)",
  host: env("SPOTTER_PG_HOST") || "aws-0-ca-central-1.pooler.supabase.com",
  user: "coach.tfmxdbxgqxahsgxckqpl",
  password: env("SPOTTER_COACH_PASSWORD"),
  writable: true,
  conventions: SPOTTER_CONVENTIONS,
};

// CalTal's coach login: general reads, plus the food-logging tools (the only writes).
const CALTAL = {
  name: "caltal",
  label: "CalTal (food log, saved foods, daily nutrition totals, goals, weight)",
  host: env("CALTAL_PG_HOST"),
  user: "coach.virurqttoukgzrpdsizs",
  password: env("CALTAL_COACH_PASSWORD"),
  writable: false, // for caltal_sql; caltal.ts opens its own read-write transactions
  conventions: CALTAL_CONVENTIONS,
};

function buildServer() {
  const server = new McpServer({ name: "coach", version: "1.0.0" });
  registerPostgres(server, SPOTTER);
  registerPostgres(server, CALTAL);
  registerCaltalFoods(server, CALTAL);
  registerGarmin(server);
  registerIntervals(server);
  return server;
}

const handler = createMcpHandler(buildServer);

// Compare the presented secret with ours in constant time (by hashing both).
async function authorized(req: Request): Promise<boolean> {
  const expected = env("COACH_MCP_TOKEN");
  const header = req.headers.get("authorization") ?? "";
  const presented = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  if (expected.length < 32 || !presented) return false;
  const digest = async (s: string) => new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
  const [a, b] = await Promise.all([digest(expected), digest(presented)]);
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

Deno.serve(async (req) => {
  // The app's activity sync checks its own caller (a signed-in Spotter user).
  if (new URL(req.url).pathname.endsWith("/sync-activities")) return handleActivitySync(req, SPOTTER);
  if (env("COACH_MCP_TOKEN").length < 32) return new Response("Coach connector isn't configured.", { status: 503 });
  if (!(await authorized(req))) return new Response("Unauthorized", { status: 401 });
  return handler.fetch(req);
});
