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
- Project ref `tfmxdbxgqxahsgxckqpl`; URL and publishable key are in `js/core.js`.
- `index.html` (markup), `styles.css` (placeholder look until the design round), `js/core.js` (client, helpers, state, toast; loaded first), `js/app.js` (sign-in, sign-out, start-up; loaded last). New screen files go between them.

## Supabase setup status
- [ ] Spotter project created (Data API on; auto-grant new tables OFF; auto-RLS ON)
- [x] `supabase/schema.sql` run in the SQL editor (safe to re-run). Done 2026-12-13, after dropping tables left by an earlier draft schema.
- [x] Steve's user created (Authentication → Users → Add user, Auto Confirm)
- [x] "Allow new users to sign up" turned OFF (Authentication → Sign In / Providers, top section; do NOT disable the Email provider itself)
- [ ] Site URL set to the Pages address; `http://localhost:8001/**` added to Redirect URLs (only needed for emailed links and Google sign-in; password sign-in works without it)
- [ ] Block 1 plan loaded (the coach chat will supply SQL inserts). The SQL editor has no `auth.uid()`, so every insert must set `user_id` explicitly (see the note at the top of `schema.sql`).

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

Time exercises (`measure = 'time'`) use the same rule in seconds: no history → `rep_min` s; every set reached `rep_max` s → add load if the exercise is loaded, otherwise hold at `rep_max` and show "At max time: ask the coach for a harder variant"; otherwise last seconds + 5 per set, capped at `rep_max`.

These targets are the **defaults** in the set screen; Steve can always change weight, reps or time before or after the set, and the next session works from what was actually logged.

Guards:
- **Dumbbell cap:** Steve's dumbbells max out at 50 lb. Never target above `DUMBBELL_MAX = 50`. When capped, keep 50 lb and show "At max weight: add reps or slow the lowering".
- **Shoulder guard:** if the most recent finished session (of any kind, not just one containing that exercise) had `shoulder_pain > 3`, do not increase load for exercises with pattern `push_horizontal`, `push_vertical` or `shoulders`. Show the `shoulder_note` and suggest holding or reducing.
- Bodyweight exercises (null load): progress reps only.

## Screens (mobile-first; used mid-workout, one-handed, sweaty)
1. **Sign in:** email + password; session persists.
2. **Today (workout overview):** picks the planned session for today's weekday from the active block. Allow choosing another planned session, or starting an ad-hoc session. Lists exercises in order with target sets × reps (or seconds) @ load, superset pairing, any `shoulder_note`, and an estimated duration (sets, reps and `rest_seconds`). Starting the workout creates the `sessions` row.
3. **Set by set:** walks through the workout one set at a time, in order; supersets alternate (A1, A2, rest, A1, A2 …).
   - The current set shows large: "Set 2 of 3: 40 lb × 10", the `target_rir` cue, the `shoulder_note`, and last session's results. Per-side exercises are labelled "per arm/leg".
   - Weight and reps (or seconds) default to the progression targets and can be changed with large +/− steppers (weight by `load_increment`) **at any time: before, during the set, or during rest**.
   - One big button per set: **Start set** → (lifting) → **Done**. Done saves the set immediately (`started_at`, `completed_at`). Done is always tappable, so forgetting Start still saves the set (`started_at` null). For time exercises the Start→Done timer is the measurement (editable after).
   - **Rest:** after Done, a rest timer counts up against `rest_seconds`, and the screen shows the **next set** (exercise, weight, reps), editable. Tapping Start set ends the rest.
   - Warm-up toggle on a set (`is_warmup`; excluded from progression). Editing or removing a logged set is possible.
4. **Finish:** shoulder pain 0–10 and session RPE 1–10 (both required, one tap each), optional notes, save (sets `ended_at`).
5. **History (simple):** past sessions by date; tap for sets. Per-exercise "recent sessions" view. No charts in v1.

Design: big tap targets, minimal typing, fast load, readable at arm's length on a phone in a home gym (possibly dim). Spotter's own look, to be chosen in a short design round (2–3 directions on Today and the set screen) before the screens are built. Keep CalTal's accessibility rules: WCAG AA contrast, visible focus, labelled icon buttons, pinch-zoom on, 16px+ inputs, `prefers-reduced-motion`; plain, factual copy (no cheerleading, no scolding).

## Out of scope for v1
Plan editor, charts, Garmin integration, progress photos, Google sign-in, social/friend features, offline sync (nice later; don't block on it).

## Later (noted, not decided)
- **Warm-up sets:** the app could suggest ramp-up sets for barbell lifts (e.g. 50% × 8, 75% × 4), or the coach could write them into the plan. For v1 Steve adds warm-ups himself with the warm-up toggle.
- **Coach export / backups:** a script like CalTal's `scripts/backup.py` that saves every table (free Supabase plan has no downloadable backups) and can export recent sessions and sets for the coach chat.

## Training context
Kept in `CLAUDE.local.md` (gitignored: the repo is public). Use it for sensible defaults and copy, not app logic.
