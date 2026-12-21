# Spotter: project handoff

Spotter is Steve's personal workout app. It shows today's planned workout, pre-fills targets using a progression rule, logs what was actually done, and stores everything in Supabase so a separate Claude chat (the "coach") can review training weekly alongside nutrition (CalTal) and Garmin data.

Sibling app: **CalTal** (calorie/macro tracker, Supabase backend, Google sign-in, hosted on GitHub Pages at thesteveaitken.github.io/caltal; local repo `../caltal`). Match CalTal's stack, code conventions and accessibility rules. Look at its repo (its CLAUDE.md especially) before choosing anything new. Spotter has **its own visual identity**: do not copy CalTal's colours, fonts or "ledger" concept by default.

## How Steve likes to work
- Talk through options before implementing. Propose, then build.
- Favour the simpler path.
- Verify claims; don't assert things you haven't checked.
- When adding a new file or function, explain its purpose briefly.

## Stack
- Static frontend on GitHub Pages: `https://thesteveaitken.github.io/spotter` (repo: `spotter`). Mirror CalTal's structure: `index.html` (markup only), `styles.css`, and plain scripts in `js/` that share globals (no modules, no framework, no build step), loaded in a fixed order with `js/core.js` first (Supabase client, shared helpers, shared state) and `js/app.js` last. `supabase-js` from a pinned CDN script. Reuse CalTal's helper patterns (`$`, `show()` with the `hidden` attribute, `must()`, `withBusy()`, `newId()`, `ymd()`, a `reset…State()` per file).
- Unlike CalTal there is no guest mode: signed-out visitors see only the sign-in screen.
- Dates: always send the **local** date (`performed_on`) from the app; the database's `current_date` is UTC.
- Supabase (separate project/account from CalTal) via `supabase-js`.
- Auth: **email + password** for now. Google sign-in may come later (CalTal's Google OAuth client can be reused by adding Spotter's callback URL).
- Only the **anon/publishable key** goes in the frontend. Never the service role key. Security relies entirely on RLS.

## Run and files
- **Local:** from the project folder, `python3 -m http.server 8001`, open http://localhost:8001 (8001 so it can run beside CalTal on 8000). Hard-refresh after edits.
- Project ref `tfmxdbxgqxahsgxckqpl`; URL and publishable key are in `js/core.js`. The secret key (`sb_secret_...`) goes only in `scripts/.env` (gitignored), never in the app, the repo or chat.
- **Backups:** the free Supabase plan has none downloadable, so `scripts/backup.py` (ported from CalTal's; standard library only) saves every table, plus the sign-in accounts' id and email, to one dated JSON file (`spotter-backup-YYYY-MM-DD-HHMMSS.json`, mode 0600) in `Spotter_Backups` next to the repo folder (or `SPOTTER_BACKUP_DIR` / `--dir`), keeping the newest 12 and warning if a table shrank. Weekly via launchd (`--schedule` / `--unschedule`, job `app.spotter.backup`; Sundays 10:15, after CalTal's 10:00, or on next wake; `backup.log` in the backup folder, notification on failure); run it by hand before risky database changes. `scripts/restore_backup.py [FILE]` puts rows back: dry run unless `--apply`, only adds missing rows unless `--overwrite`, never deletes, `--table` / `--user` to narrow it. **A new table must be added to `TABLES` in `scripts/backup.py`** (in foreign-key order, with its primary key) **and to the `service_role` grant in `schema.sql`** (auto-grant is off, so the secret key can't read a table without it), or it is not backed up. Backups hold everyone's data: never put them in the repo or chat.
- **Coach login:** `supabase/coach_role.sql` (run after `schema.sql`; safe to re-run) creates a Postgres login `coach` with its own RLS policies, scoped to the users listed for it in `coach_links` (rows added only in the SQL editor). It connects through the **Session pooler** (`aws-0-ca-central-1.pooler.supabase.com:5432`, user `coach.tfmxdbxgqxahsgxckqpl`; direct connections are IPv6-only on the free plan); max 3 connections, 30 s statement timeout. The password lives only in Steve's password manager and the coach connector's secrets. A new table gets no coach access unless `coach_role.sql` grants it and adds policies. Since auth.uid() is null for the coach, its inserts set `user_id` explicitly.
- **Coach connector (online):** `supabase/functions/coach/` is a Supabase Edge Function in Spotter's project, an MCP server that the coach Project on claude.ai uses (custom connector "Coach (Spotter, CalTal, Garmin)", URL `https://tfmxdbxgqxahsgxckqpl.supabase.co/functions/v1/coach`, sign-in "API key", sent as `Authorization: Bearer`). Decided 2026-12-20 (the Project runs in the cloud, so local connectors can't serve it); replaced the earlier local Claude Desktop connectors. Every request needs the `COACH_MCP_TOKEN` secret (compared in constant time; <32 chars = refuse everything with 503). One module per data source (adding one: see the checklist below):
  - `postgres.ts`: `spotter_schema` / `spotter_sql` as Spotter's coach login (writes; one transaction per call, `dry_run` rolls back; single statements via pg's extended protocol; no transaction control or SET; fresh connection per call; 500 rows max) and `caltal_schema` / `caltal_sql` as CalTal's read-only coach login (`begin read only`). Pooler certificates verified against Supabase's root CA (`supabase_ca.ts`, public). Update the `SPOTTER_CONVENTIONS` / `CALTAL_CONVENTIONS` text in `index.ts` when a data model changes.
  - `garmin.ts`: `garmin_activities`, `garmin_activity`, `garmin_recovery` (≤31 days), `garmin_get` (any read endpoint on Garmin's host, never the token path); Garmin's official Personal API (endpoints and auth from `garmin/connect-personal-api-python`); bearer token cached in memory; replies compacted (time series >60 points summarised unless `full`; 60k chars max).
  - Secrets (dashboard: Edge Functions → Secrets, or `supabase secrets set`; values are trimmed): `COACH_MCP_TOKEN`, `SPOTTER_COACH_PASSWORD`, `CALTAL_COACH_PASSWORD`, `CALTAL_PG_HOST`, `GARMIN_PERSONAL_API_KEY`. `supabase secrets list --remote=tfmxdbxgqxahsgxckqpl` shows SHA-256 digests only, handy to check a value without revealing it. When the Garmin key expires (1 year): new key, update the secret; no redeploy.
  - Deploy (Supabase CLI, signed into the account that owns Spotter): `supabase functions deploy coach --remote=tfmxdbxgqxahsgxckqpl --no-verify-jwt --use-api` (the function checks its own secret; `--use-api` bundles server-side, no Docker; pinned imports in `deno.json`). Request logs: `supabase logs --remote=tfmxdbxgqxahsgxckqpl --service function-edge --since 30m --output-format json` (status per request; claude.ai calls come from 160.79.x).
  - Local test: Deno (`deno check index.ts`); the Postgres module has a test-only `insecureForTests` option (code only, no secret or setting can turn TLS off).
  - **Adding a data source** (talk it through with Steve first: what the coach should read, and whether it may write):
    1. Scoped access, never an admin key: a Postgres database gets its own `coach` login with RLS like `supabase/coach_role.sql` here (writes) or in CalTal (read only), with a `coach_links` row for Steve, checked by signing in as the coach before use; an API gets its own personal key or token with the narrowest scope it offers.
    2. Code: a Postgres database is one more `registerPostgres(...)` call in `index.ts` (name, label, host, `coach.<ref>` user, password secret, `writable`, a conventions text with units and meanings); anything else is a new module like `garmin.ts` with `<source>_` tool names, read-only unless agreed, replies compacted.
    3. Secrets: add them in the dashboard (Edge Functions → Secrets); names can't start with `SUPABASE_`; check with `supabase secrets list` (digests).
    4. Test locally with Deno against fakes (as for Garmin and Postgres), `deno check index.ts`, deploy, then check the request logs and ask the coach to use the new tools.
    5. Docs: this section (tools, secrets), the source's own repo if it has one (its coach login and that it's read by Spotter's coach), and the source's backup if it gains a table (e.g. `coach_links`).
    claude.ai picks up new tools without reconnecting.
- `icons/` (favicon, SVG, 192/512 PNGs, apple-touch icon) and `manifest.webmanifest` (add to home screen, standalone). The logo mark is also inlined in `index.html` (header and sign-in) without its background square; if the logo changes, update both.
- `index.html` (markup), `styles.css` (instrument-panel tokens), then scripts in this order:
  - `js/core.js`: client, helpers (`$`, `show`, `must`, `withBusy`, `newId`, `ymd`, `isoDow`, `dayStart`, `addDays`, `weekOf` (Monday of the ISO week), `fmtDate`), toast.
  - `js/plan.js`: `loadPlan()`: active block, `plannedSessions`, `plannedBySession` (planned exercises with `exercise` embedded). `blockWeeks()` / `blockWeekText()`: the block's weeks are ISO weeks (Mon–Sun), week 1 being the week `start_date` falls in; Today's "week N of M" and the Plan view both use them.
  - `js/progression.js`: `loadHistory()` / `setHistory()` and `targetsFor(pe)` (the progression rule), plus number formatting. `setHistory` is split out so the rule can be tested without a database.
  - `js/workout.js`: the workout view (session chips, rest-day panel, exercise rows, duration estimate, Start bar). A planned session worked on today counts as today's whatever its planned day: its chip says "Today" and comes first (no "Rest day" chip), and its line says "Planned Tue". Finished today: a "Done today" panel (opens the workout) and a quiet "Do it again" instead of the Start bar.
  - `js/live.js`: the live workout, design v2 (mock-up row "v2 · two states, fixed zones"). `buildSlots()` turns the planned session into an ordered list of set slots (supersets round by round). Two phases: `between` (readout = rest timer, or the target when there is no rest, e.g. inside a superset round or the first set) and `lifting` (readout = rep target with set time secondary; for timed exercises the clock toward the target). Warm-ups: the coach's `planned_exercises.warmups` (`[{pct, reps, rest}]`, `pct` of the day's target weight rounded down to `load_increment`, see `warmupSets()` in `progression.js`) become slots before the working sets (a superset's: A1's, then A2's), with `warmup: true`, numbered on their own, each followed by its own `rest`; saved with `is_warmup = true`; not counted in progress or "Set N of M"; "Skip warm-up" on the exercise panel; a warm-up's weight change stays on that warm-up. Fixed zones in every phase: top bar, progress, exercise panel with its weight/reps controls, readout, context line (between sets: the set just done, with edit; lifting: this exercise's latest set today, or "Last session" on its first set), buttons (main + square: ✓ log without timing, ✕ cancel a started set). Stepper taps update figures in place (`data-bind`), no full redraw; tapping the number itself opens the keypad (`startTyping()`: times typed microwave-style, "600" = 6:00; applied on Enter or blur without a redraw, so the tap that caused the blur still lands). The edit sheet labels a timed set's value "time" (recorded, not a target) and offers "Use target" when it differs from the slot's `target`. Each set is upserted by its browser-made id the moment it's done (retries and edits never duplicate); failed saves retry every 10 s and on `online`. Clocks are drawn from timestamps by a 250 ms ticker, so a locked screen catches up. Screen wake lock while running. A weight change applies to that exercise's later sets; reps/time are per set. A workout with no Finish yet is an open session: the workout view reopens it automatically (`resumeLive()` rebuilds the slots from its saved sets by `planned_exercise_id` + `set_number`), or offers "Resume" after "Back to plan". The list sheet (top-right) shows every exercise with its sets: Go (jump; brings skipped sets back), Skip, tap a done set to edit or remove it, Finish workout, Back to plan (keeps it open), Discard (deletes the session; sets cascade). After a jump, the next set comes from `nextPending()`, wrapping round. Finish: shoulder pain 0–10 and effort 1–10 required, notes optional; waits for every set to be saved, then sets `ended_at`.
  - `js/history.js`: `showView()` (Today / Plan / History / one past workout; any `data-nav` button switches view), `openHistory()` (sessions newest first, grouped by ISO week, with `sets(count)` and the planned label embedded; limit 200), `openPastSession(id, from)` (read-only: logged sets per planned exercise, then anything unplanned; Back returns to History or Plan, whichever opened it), `resumePast()` (reopens an unfinished workout from any day so it can be finished or discarded).
  - `js/overview.js`: the plan overview ("Plan" in the menu): every week of the active block, in order, scrolled to this week. Each planned session per week: Done (with the weekday it was actually done), In progress / Not finished, To do (this week), Missed (week over; optional ones say "Not done"), or blank (future weeks); plus workouts matching no planned session. A row with a logged workout opens it (`openPastSession`); any other row opens that session in the workout view.
  - `js/app.js`: sign-in, sign-out, start-up, and the header: the logo goes to Today; the menu (top right) has Today, Plan, History, then the signed-in email and Sign out. New pages (Settings, Profile) go in the menu above Sign out; calls every `reset…State()` on a new user. Loaded last (after `live.js`, `history.js`, `overview.js`).
- App rules from the Block 1 review: in a superset, go A1 → A2 with no rest, then rest the last member's `rest_seconds`; mobility exercises at their max time show no "ask the coach" note; a weekday with no planned session shows a rest-day panel with what's next, and any session can be started today.
- The duration estimate (4 s/rep, 20 s setup per set, rests, 60 s changeover) is rough; recalibrate from real session times once there are some.

## Supabase setup status
- [x] Spotter project created (Data API on; auto-grant new tables OFF; auto-RLS ON)
- [x] `supabase/schema.sql` run in the SQL editor (safe to re-run). Done 2026-12-13, after dropping tables left by an earlier draft schema.
- [x] Steve's user created (Authentication → Users → Add user, Auto Confirm)
- [x] "Allow new users to sign up" turned OFF (Authentication → Sign In / Providers, top section; do NOT disable the Email provider itself)
- [ ] Site URL set to the Pages address; `http://localhost:8001/**` added to Redirect URLs (only needed for emailed links and Google sign-in; password sign-in works without it)
- [x] Block 1 plan loaded (2026-12-14: 4 sessions, 24 planned exercises) (the coach chat will supply SQL inserts). The SQL editor has no `auth.uid()`, so every insert must set `user_id` explicitly (see the note at the top of `schema.sql`).

Steve may open Spotter to friends later. The schema is already multi-user (every row has `user_id`, per-user RLS). Don't build anything that assumes a single user.

## Data model (see `supabase/schema.sql` for the source of truth)
- `exercises`: library. `user_id IS NULL` = standard (seeded, read-only from the app); users may add their own. Fields: `equipment`, `pattern`, `measure` (`reps` or `time`), `per_side` (weight/reps logged per arm or leg), `load_increment`, `shoulder_note` (warning or cue to show).
- `blocks`: training blocks; one `is_active` per user.
- `planned_sessions`: template days in a block. `day_of_week` is ISO (1 = Mon … 7 = Sun; JS `getDay()` is 0 = Sun, so convert); null = floating/optional.
- `planned_exercises`: per-day prescription: `sets`, `rep_min`, `rep_max` (**seconds** for `time` exercises), `target_rir` (shown as a cue, "stop with 2 in the tank"; not logged, not used by progression), `start_load`, `rest_seconds`, `superset_group`, `sort_order`.
- `sessions`: performed workouts. `performed_on` (local date, no default), `started_at`, `ended_at`, `shoulder_pain` 0–10 (worst during session), `session_rpe` 1–10 (how hard the whole workout was), `notes`. Null `shoulder_pain`/`session_rpe` = not finished.
- `sets`: every logged set, saved as soon as it is done. `weight_lbs` (**per dumbbell** for dumbbell work; null for bodyweight), `reps` (reps exercises) or `duration_seconds` (time exercises), `is_warmup`, `started_at` (Start tap; null if skipped), `completed_at` (Done tap). Set length and rest are derived from these timestamps, not stored.
- RLS also checks references: a row can only point at rows its owner can see (own rows, or standard exercises).

Units are **pounds** and **seconds**. Plans are written by the coach as SQL. **No plan-editing UI in v1.** Effort is not logged per set (no RIR): session RPE at Finish covers effort.

Not logged in Spotter: cycling (Garmin records it; if Today should mention the Saturday ride, the coach can add a planned session with no exercises).

## Progression rule (double progression), computed in the app
For each planned exercise, find the most recent session containing working sets (`is_warmup = false`) for that `exercise_id`:
1. **No history:** target load = `start_load`, target reps = `rep_min`.
2. **Every working set last time reached `rep_max`** (and the planned number of sets was completed): target load = last load + `exercises.load_increment`, target reps = `rep_min`.
3. **Otherwise:** same load; target reps = each set's last reps + 1, capped at `rep_max`.

"Last load" = the heaviest working-set weight from that session. Reps alone decide progression (no RIR condition, by choice).

**Mobility** (`pattern = 'mobility'`, timed) always targets `rep_max`: it's a routine to complete, not something to build up (decided 2026-12-17). Other time exercises (`measure = 'time'`) use the same rule in seconds: no history → `rep_min` s; every set reached `rep_max` s → add load if the exercise is loaded, otherwise hold at `rep_max` and show "At max time: ask the coach for a harder variant"; otherwise last seconds + 5 per set, capped at `rep_max`.

These targets are the **defaults** in the set screen; Steve can always change weight, reps or time before or after the set, and the next session works from what was actually logged.

Guards:
- **Dumbbell cap:** Steve's dumbbells max out at 50 lb. Never target above `DUMBBELL_MAX = 50`. When capped, keep 50 lb and show "At max weight: add reps or slow the lowering".
- **Shoulder guard:** if the most recent finished session (of any kind, not just one containing that exercise) had `shoulder_pain > 3`, do not increase load for exercises with pattern `push_horizontal`, `push_vertical` or `shoulders`. Show the `shoulder_note` and suggest holding or reducing.
- Bodyweight exercises (null load): progress reps only.

## Screens (mobile-first; used mid-workout, one-handed, sweaty)
1. **Sign in:** email + password; session persists.
2. **Workout view (one day):** one planned session for any date: today, past or future. Opens on today's planned session (today's weekday from the active block). Allow choosing another planned session, or starting an ad-hoc session. Lists exercises in order with target sets × reps (or seconds) @ load, superset pairing, any `shoulder_note`, and an estimated duration (sets, reps and `rest_seconds`). Past days show what was done against the plan; future days show targets labelled "if done next" (progression depends on the next session). Only today's has **Start workout**, which creates the `sessions` row.
3. **Live workout (set by set):** walks through the workout one set at a time, in order; supersets alternate (A1, A2, rest, A1, A2 …).
   - Timers: **workout** (small, always visible), **set** (dominant while lifting), **rest** (dominant while resting, against `rest_seconds`). **One dominant readout per state**; anything that clutters goes behind a tap.
   - After Done, the screen shows the set just done **and** the next set, both editable.
   - The current set shows large: "Set 2 of 3: 40 lb × 10", the `target_rir` cue, the `shoulder_note`, and last session's results. Per-side exercises are labelled "per arm/leg".
   - Weight and reps (or seconds) default to the progression targets and can be changed with large +/− steppers (weight by `load_increment`) **at any time: before, during the set, or during rest**.
   - One big button per set: **Start set** → (lifting) → **Done**. Done saves the set immediately (`started_at`, `completed_at`). Done is always tappable, so forgetting Start still saves the set (`started_at` null). For time exercises the Start→Done timer is the measurement (editable after).
   - **Rest:** after Done, a rest timer counts up against `rest_seconds`, and the screen shows the **next set** (exercise, weight, reps), editable. Tapping Start set ends the rest.
   - Warm-up sets come from the plan (decided 2026-12-15: the coach defines them in `planned_exercises.warmups` as % of the working target, reps and rest; Steve adjusts or skips them on the day). Saved with `is_warmup`; excluded from progression. No per-set warm-up toggle. Editing or removing a logged set is possible.
4. **Finish:** shoulder pain 0–10 and session RPE 1–10 (both required, one tap each), optional notes, save (sets `ended_at`).
5. **History (simple):** past sessions by date, grouped by week (time, sets, shoulder pain, effort); tapping one shows what was logged against the plan, read-only. Editing past sets from History is not built (edit during the workout instead). Per-exercise "recent sessions" view later. No charts in v1.
6. **Plan overview (calendar):** each week of the active block with its planned days (incl. optional ones) and status: done, missed, upcoming. **Shifting happens by doing** (decided 2026-12-14): a planned session counts as done if it was logged any day that ISO week, and shows on the day it was actually done. No stored schedule or moves (that would be a new table and plan editing; add only if Steve wants to rearrange ahead of time).

What gets logged where: anything with weights or reps → Spotter; cardio (spin, rides) → Garmin only. An optional day like "arms + easy spin" logs the arms in Spotter, the spin in Garmin.

Build order: live workout mock-up → workout view (today) → live workout → finish → history → plan overview.

Design direction (decided 2026-12-14): **instrument panel**, **dark by default**. Calm, precise panels; the active timer borrows scoreboard scale, everything else panel-sized. Approved starting point: the live-workout mock-up (https://claude.ai/artifact/F3nEpJ4uKm6HqgnU4YbnwL: Ready / Lifting / Resting).
- Tokens: ground `#0E1113`, panel `#161A1D` (border `#222A30`), control `#1E2428` (border `#2A3137`), text `#E8ECEF`, dim `#9BA6AF`, signal (mint) `#6EE7C8` with `#0B1F1A` text on it; one signal colour for anything active.
- Fonts: IBM Plex Sans (words), IBM Plex Mono (every number). Small labels uppercase, letter-spaced.
- Dominant readout per state: Ready = target weight × reps (72px); Lifting = set timer (120px); Resting = rest timer (~104px) with a bar toward `rest_seconds`. Workout time small top-left; 7-segment exercise progress bar; overview button top-right.
- Rest past `rest_seconds`: keeps counting and shows "+0:15 over" in a second colour (text, not colour alone); no sound or vibration for now. Timed sets use the Lifting layout with "of 0:45". Big tap targets, minimal typing, fast load, readable at arm's length on a phone in a home gym (possibly dim). Keep CalTal's accessibility rules: WCAG AA contrast, visible focus, labelled icon buttons, pinch-zoom on, 16px+ inputs, `prefers-reduced-motion`; plain, factual copy (no cheerleading, no scolding).

## Out of scope for v1
Plan editor, charts, Garmin integration in the app, progress photos, Google sign-in, social/friend features, offline sync (nice later; don't block on it).

## Next steps (as of 2026-12-14 evening; tick as done)
**Phase 1: get Block 1 in and build the app** (manual coach steps for now)
- [x] Steve: coach Project created on claude.ai, project instructions added.
- [x] Steve: add project knowledge: the training context (main copy now lives in the Project; `CLAUDE.local.md` keeps only what the app needs) and `supabase/schema.sql` (one-off upload; dropped once the coach reads the database directly).
- [x] Steve: ask the coach for Block 1 as SQL (rules: explicit `user_id`, exercises by name, ISO days, timed exercises in seconds, one transaction, one active block); run it in the SQL editor; run the check query.
- [x] Claude: workout view (today), live workout (v2: resume, workout list, skip/jump, edit/remove sets, discard), Finish, History (read-only past workouts; resume unfinished ones), app icons + manifest, logo, header menu. All pushed (last commit `b957cbf`) and tested in headless Chrome with a fake client; not yet used for a real workout.
- [x] Steve: first real workout, Full Body A, 2026-12-16. Feedback fixed the same day: lifting shows this exercise's previous set (not last session) from set 2; a session done today shows a "Done today" panel and a quiet "Do it again" instead of the Start bar; manifest asks for portrait (iOS likely ignores it: use Control Center's orientation lock).
- [x] (was) Steve: Hard-refresh https://thesteveaitken.github.io/spotter on the phone (add it to the home screen), run Wednesday's Full Body A for real, and note anything clunky. Try: leaving mid-workout and coming back (resume), the list (top right in the workout), editing a set, Finish. Clear any test workouts first with `delete from public.sessions where performed_on = '<date>';` (sets go with them).
- [ ] Claude: fix whatever the first real workout turns up.
- [x] Claude: **plan overview (calendar)** (2026-12-15): `js/overview.js`, "Plan" in the menu. Decided with Steve: Missed only once the week is over; weeks in order, scrolled to this week; every row tappable (future ones show targets "if done next"). Tested in headless Chrome with a fake client.
- [x] Claude: warm-up sets (2026-12-15): coach-defined in `planned_exercises.warmups`, shown on Today, logged with `is_warmup = true`, skippable. Tested with a fake client.
- [x] Steve: run `supabase/schema.sql` again (adds `planned_exercises.warmups`), replace `schema.sql` in the coach Project's knowledge, and ask the coach for warm-ups as SQL.
- [ ] Claude: once a few real sessions exist, recalibrate the duration estimate (`SEC_PER_REP`, `SET_SETUP`, `CHANGEOVER` in `js/workout.js`; Data so far: Full Body A on 2026-12-16 took ~34 min against an estimate of ~36 (with the shoulder warm-up and lift warm-ups in the plan), so the constants look about right; check against a few more, especially Sunday's longer session. The coach's plan note says ~45 min.)

**Phase 2: the coach connects directly**
Done 2026-12-20. The coach Project runs in the **cloud** (local Claude Desktop connectors can't serve it). It now uses one online connector, the `coach` Edge Function (see Run and files), which reads Spotter, CalTal and Garmin and writes Spotter plans through the RLS-scoped coach logins. History: the Project first reached Spotter through claude.ai's full-access Supabase connector (Steve's account; bypassed RLS); that was restricted to Spotter read-only, then replaced by the coach connector. Local `coach/spotter-mcp.js` and `coach/garmin-mcp.js` were built and used from Claude Desktop, then removed once the online connector worked.
- [x] Steve: reconnect claude.ai's Supabase connector with the restricted URL above. Done 2026-12-20 as custom connector "Supabase (Spotter, read-only)": tools now execute_sql, list_tables, list_migrations, list_extensions.
- [x] Steve: in a regular Claude Desktop chat (not the Project), ask it to list its tools; check `spotter` and `garmin` are usable. Done 2026-12-20: both listed; garmin returned the week's real activities (indoor ride, three strength sessions). `spotter` not yet exercised with a real call.
- [x] Steve: decide where the coach lives: the cloud Project, with the connectors online (decided 2026-12-20: Garmin, CalTal and Spotter reads, Spotter plan writes; more sources may come).
- [x] Claude: CalTal read-only coach login (`caltal/supabase/coach_role.sql`, 2026-12-20; Steve ran it and a check signed in as the coach passed).
- [x] Claude: online coach connector (`supabase/functions/coach`, 2026-12-20), deployed. Test from the coach Project passed: CalTal daily totals, Garmin activities, Spotter dry-run plan change.
- [x] Steve: remove the "Supabase (Spotter, read-only)" connector from claude.ai and the `spotter` / `garmin` entries from Claude Desktop's config (they point at deleted files; the config also holds the Spotter coach password).
- [x] Steve: update the coach Project's instructions (2026-12-20: Data access section, plan changes = propose, dry run, commit after Steve's yes; weekly review uses all three sources): use the Coach connector; call `<source>_schema` before writing SQL; preview Spotter plan changes with `dry_run` before committing; drop `schema.sql` from the Project's knowledge.
- [x] Claude: `supabase/coach_role.sql` (2026-12-20): a `coach` login scoped by RLS to the users in `coach_links` (no ids or secrets in the repo). Plans: read/add/change; delete only `planned_exercises`, and only those with no logged sets; blocks retired with `is_active = false`. `exercises`: read; add or change own (not standard). `sessions`/`sets`: read only. Writes keep ownership consistent (same user across block, planned session, planned exercise).
- [x] Steve: run it; set the coach password in the SQL editor (kept only in Claude Desktop's config); add his `coach_links` row. Done 2026-12-20; a one-off check signed in as the coach (connection through the pooler, about 20 allowed/refused actions, rolled back) passed.
- [x] Claude: Spotter backup and restore scripts (2026-12-20; ported from CalTal's; tested against a fake server).
- [x] Steve: put Spotter's own secret key in `scripts/.env` (never in the repo or chat), run `python3 scripts/backup.py`, then `python3 scripts/backup.py --schedule`. Done 2026-12-20; first backup: 22 exercises, 28 planned exercises, 3 sessions, 51 sets.
- [x] Steve: create a Garmin Personal API key (Garmin Connect web → Personal API Key, 1-year expiry; calendar reminder to renew). Done 2026-12-20.
- [x] Claude: Spotter connector for Claude Desktop (2026-12-20): `coach/spotter-mcp.js`, tested end to end against a local Postgres (PGlite) with an MCP client.
- [x] Steve: set it up (`coach/README.md`: `npm ci`, download the CA certificate, add it to Claude Desktop's config with the coach password). Done 2026-12-20 (Claude Desktop: Settings → Desktop app → Extensions → Local MCP servers → Edit config).
- [x] Claude: Garmin connector (2026-12-20): `coach/garmin-mcp.js`, tested against a fake Garmin server with an MCP client.
- [x] Steve: save the key file and add `garmin` to Claude Desktop's config (`coach/README.md`). Done 2026-12-20.
- [x] Test: the coach reads Spotter and writes a plan change (dry run, then for real). Confirmed by Steve 2026-12-20, but through the Supabase connector, not ours (see above): `coach/spotter-mcp.js` is still untested with a real tool call.
- [x] Test: a Claude Desktop chat reads Garmin (2026-12-20).

**Phase 3: later**
- [x] CalTal read-only coach login (done in Phase 2; `daily_totals` is `security_invoker`).
- [ ] Supabase Site URL + `http://localhost:8001/**` redirect (needed only for emailed links / Google sign-in).

## Later (noted, not decided)
- **Edit past sets from History:** fix a weight or rep count after the workout is finished (and maybe add a forgotten set or remove one). Today, sets can only be edited during the workout. Note that a change affects the next session's targets.
- **Coach export:** export recent sessions and sets for the coach chat (backups are done; this is only needed if the coach can't read the database directly).

## Training context
Kept in `CLAUDE.local.md` (gitignored: the repo is public). Use it for sensible defaults and copy, not app logic.
