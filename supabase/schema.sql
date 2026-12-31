-- =====================================================================
-- Spotter: database schema
-- Stores the training plan (what to do) and the workout log (what was
-- done), so the app can show today's workout, pre-fill targets from the
-- progression rule, and the coach chat can review the data weekly.
--
-- Safe to re-run in the Supabase SQL editor (if not exists, drop policy
-- if exists, seed skips existing names). Convention, as in CalTal: each
-- create table shows the full current shape; a column added later goes
-- both in the create table and in an "alter table ... add column if not
-- exists" line right under it, so existing databases catch up.
--
-- Security model:
--   * RLS on every table; signed-in users see only their own rows.
--   * exercises with user_id = NULL are a shared standard library,
--     readable by any signed-in user, editable only via the SQL editor.
--   * A row may only point at rows its owner can see (checked in the
--     policies), so nobody can attach data to another user's plan or log.
--   * Nothing is exposed to signed-out visitors (anon has no grants).
-- Units: weights in pounds; times in seconds.
--
-- NOTE FOR THE COACH (plan SQL run in the SQL editor):
--   user_id defaults to auth.uid(), which is NULL in the SQL editor, and
--   user_id is NOT NULL on every table except exercises. Every insert into
--   blocks, planned_sessions and planned_exercises must set user_id
--   explicitly (look it up in Authentication -> Users). Only one block per
--   user can be active: set the old one's is_active = false first.
-- =====================================================================


-- ---------------------------------------------------------------------
-- exercises: the exercise library.
-- measure: 'reps' (sets logged as reps) or 'time' (sets logged as
-- duration_seconds, e.g. Plank). load_increment is how much weight to add
-- when the progression rule says "go up". shoulder_note is a warning or
-- cue the app shows with the exercise.
-- per_side: true = weight/reps are per arm or leg (the app then shows
-- "reps / leg"); false = reps are the total.
-- dumbbells: how many are held at once, 1 or 2 (null if not a dumbbell
-- exercise). weight_lbs is always the weight of one dumbbell.
-- gear: what else it needs, e.g. {bench,"squat stands"} (bands come from
-- equipment). how_to: two or three plain sentences for the details sheet.
-- ---------------------------------------------------------------------
create table if not exists public.exercises (
  id              uuid primary key default gen_random_uuid(),
  user_id         uuid references auth.users(id) on delete cascade default auth.uid(),  -- null = standard
  name            text not null,
  equipment       text not null check (equipment in ('barbell','dumbbell','bodyweight','band','bike','other')),
  pattern         text check (pattern in ('squat','hinge','lunge','push_horizontal','push_vertical','pull_horizontal','pull_vertical','arms','shoulders','core','calves','conditioning','mobility')),
  measure         text not null default 'reps' check (measure in ('reps','time')),
  per_side        boolean not null default false,   -- true = weight/reps logged per arm or leg
  load_increment  numeric(5,2) not null default 5,
  shoulder_note   text,
  dumbbells       smallint check (dumbbells in (1, 2)),
  gear            text[],
  how_to          text,
  created_at      timestamptz not null default now()
);
alter table public.exercises add column if not exists dumbbells smallint check (dumbbells in (1, 2));
alter table public.exercises add column if not exists gear text[];
alter table public.exercises add column if not exists how_to text;
-- One standard exercise per name (lets the seed below skip existing rows).
create unique index if not exists exercises_standard_name on public.exercises (name) where user_id is null;


-- ---------------------------------------------------------------------
-- blocks: one row per training block (e.g. "Block 1", 5 weeks).
-- Only one active block per user (enforced by the index below).
-- ---------------------------------------------------------------------
create table if not exists public.blocks (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null references auth.users(id) on delete cascade default auth.uid(),
  name        text not null,
  start_date  date not null,
  weeks       smallint not null check (weeks between 1 and 16),
  is_active   boolean not null default true,
  notes       text,
  created_at  timestamptz not null default now()
);
create unique index if not exists blocks_one_active_per_user on public.blocks (user_id) where is_active;


-- ---------------------------------------------------------------------
-- planned_sessions: the template days in a block (e.g. "Full Body A" on
-- Wednesday). day_of_week is ISO: 1 = Mon ... 7 = Sun; null = floating.
-- kind: 'strength' (has planned exercises, logged in the app) or 'ride'
-- (no planned exercises; recorded on the Garmin watch, not in the app;
-- put the target in notes, e.g. '60 min easy, zone 2').
-- only_week: null = repeats every week of the block; a date (the Monday of
-- a week) = an extra session that exists in that week only.
-- ---------------------------------------------------------------------
create table if not exists public.planned_sessions (
  id           uuid primary key default gen_random_uuid(),
  user_id      uuid not null references auth.users(id) on delete cascade default auth.uid(),
  block_id     uuid not null references public.blocks(id) on delete cascade,
  label        text not null,
  day_of_week  smallint check (day_of_week between 1 and 7),
  is_optional  boolean not null default false,
  sort_order   smallint not null default 0,
  notes        text,
  kind         text not null default 'strength' check (kind in ('strength','ride')),
  only_week    date check (extract(isodow from only_week) = 1)
);
alter table public.planned_sessions add column if not exists kind text not null default 'strength' check (kind in ('strength','ride'));
alter table public.planned_sessions add column if not exists only_week date check (extract(isodow from only_week) = 1);


-- ---------------------------------------------------------------------
-- session_week_changes: how one planned session differs in one week
-- (moved, skipped, or a different note), without touching the repeating
-- plan. At most one row per session per week; no row = as planned.
-- week_start: the Monday of the week. day_of_week: the ISO day it moves to
-- that week (null = its usual day). is_skipped: not planned that week (so
-- not missed either). notes: replaces the session's notes that week, e.g.
-- a shorter ride (null = the usual notes). Deleting a row undoes it.
-- ---------------------------------------------------------------------
create table if not exists public.session_week_changes (
  id                  uuid primary key default gen_random_uuid(),
  user_id             uuid not null references auth.users(id) on delete cascade default auth.uid(),
  planned_session_id  uuid not null references public.planned_sessions(id) on delete cascade,
  week_start          date not null check (extract(isodow from week_start) = 1),
  day_of_week         smallint check (day_of_week between 1 and 7),
  is_skipped          boolean not null default false,
  notes               text,
  created_at          timestamptz not null default now(),
  unique (planned_session_id, week_start),
  check (not (is_skipped and day_of_week is not null)),
  check (is_skipped or day_of_week is not null or notes is not null)
);


-- ---------------------------------------------------------------------
-- planned_exercises: what each planned day contains, in order.
-- For measure = 'time' exercises, rep_min / rep_max are SECONDS
-- (e.g. Plank 3 x 30-45 s).
-- start_load is the first-session weight (per dumbbell for dumbbell work;
-- null for bodyweight). After that the app derives targets from the log.
-- target_rir is shown as a cue ("stop with 2 in the tank"); it is not
-- used by the progression rule and effort is not logged per set.
-- superset_group pairs exercises done alternately ('A', 'B', ...).
-- warmups: optional warm-up sets done before the working sets, as a JSON
-- array, e.g. '[{"pct": 50, "reps": 8, "rest": 60}, {"pct": 75, "reps": 4, "rest": 90}]'.
-- pct = percent of that day's target weight (the app rounds down to the
-- exercise's load_increment; ignored for bodyweight); reps = reps, or
-- SECONDS for time exercises; rest = seconds of rest after it (optional).
-- Warm-up sets are logged with is_warmup = true and ignored by progression.
-- ---------------------------------------------------------------------
create table if not exists public.planned_exercises (
  id                  uuid primary key default gen_random_uuid(),
  user_id             uuid not null references auth.users(id) on delete cascade default auth.uid(),
  planned_session_id  uuid not null references public.planned_sessions(id) on delete cascade,
  exercise_id         uuid not null references public.exercises(id),
  sort_order          smallint not null default 0,
  sets                smallint not null check (sets between 1 and 10),
  rep_min             smallint not null check (rep_min > 0),
  rep_max             smallint not null,
  target_rir          smallint check (target_rir between 0 and 5),
  start_load          numeric(6,2),
  rest_seconds        smallint,
  superset_group      text,
  notes               text,
  warmups             jsonb check (warmups is null or jsonb_typeof(warmups) = 'array'),
  check (rep_max >= rep_min)
);
alter table public.planned_exercises add column if not exists warmups jsonb check (warmups is null or jsonb_typeof(warmups) = 'array');


-- ---------------------------------------------------------------------
-- sessions: each workout performed.
-- planned_session_id links it to the plan (null for an ad-hoc workout).
-- performed_on has no default: the app sends the LOCAL date (the
-- database's current_date is UTC, which is tomorrow on a US evening).
-- shoulder_pain (0-10, worst during the session) and session_rpe
-- (1-10, how hard the whole workout was) are asked on the Finish screen;
-- null means the session was not finished.
-- ---------------------------------------------------------------------
create table if not exists public.sessions (
  id                  uuid primary key default gen_random_uuid(),
  user_id             uuid not null references auth.users(id) on delete cascade default auth.uid(),
  planned_session_id  uuid references public.planned_sessions(id) on delete set null,
  performed_on        date not null,
  started_at          timestamptz not null default now(),
  ended_at            timestamptz,
  shoulder_pain       smallint check (shoulder_pain between 0 and 10),
  session_rpe         smallint check (session_rpe between 1 and 10),
  notes               text
);
create index if not exists sessions_user_date on public.sessions (user_id, performed_on desc);


-- ---------------------------------------------------------------------
-- sets: every set logged; the core data for progression and review.
-- Each set is saved as soon as it is done, so nothing is lost mid-workout.
-- started_at / completed_at come from the Start and Done taps: set length
-- = completed_at - started_at; rest before a set = its started_at - the
-- previous set's completed_at. started_at is null if Start was skipped.
-- reps for measure = 'reps' exercises; duration_seconds for 'time'.
-- weight_lbs is per dumbbell for dumbbell work; null for bodyweight.
-- ---------------------------------------------------------------------
create table if not exists public.sets (
  id                   uuid primary key default gen_random_uuid(),
  user_id              uuid not null references auth.users(id) on delete cascade default auth.uid(),
  session_id           uuid not null references public.sessions(id) on delete cascade,
  exercise_id          uuid not null references public.exercises(id),
  planned_exercise_id  uuid references public.planned_exercises(id) on delete set null,
  set_number           smallint not null,
  weight_lbs           numeric(6,2),
  reps                 smallint check (reps >= 0),
  duration_seconds     integer check (duration_seconds >= 0),
  is_warmup            boolean not null default false,
  started_at           timestamptz,
  completed_at         timestamptz not null default now(),
  check (reps is not null or duration_seconds is not null)
);
create index if not exists sets_session on public.sets (session_id);
create index if not exists sets_user_exercise on public.sets (user_id, exercise_id, completed_at desc);  -- "what did I do last time?"


-- ---------------------------------------------------------------------
-- activities: a summary of each ride (later runs, swims) done outside the
-- app, copied from Garmin and intervals.icu by the coach function's
-- activity sync (supabase/functions/coach/activities.ts), which the app
-- calls when it opens. The app only reads them. One row per ride: a ride
-- in both sources is matched by start time; values from intervals.icu when
-- it has them, else Garmin. garmin_id / intervals_id say where it came from.
-- performed_on is the local date. Units: metres, seconds, watts, kcal.
-- ---------------------------------------------------------------------
create table if not exists public.activities (
  id                uuid primary key default gen_random_uuid(),
  user_id           uuid not null references auth.users(id) on delete cascade default auth.uid(),
  sport             text not null check (sport in ('ride')),
  performed_on      date not null,
  started_at        timestamptz not null,
  name              text,
  indoor            boolean not null default false,
  moving_seconds    integer,
  distance_m        integer,
  elevation_gain_m  integer,
  avg_hr            smallint,
  max_hr            smallint,
  calories          integer,
  avg_power         smallint,
  normalized_power  smallint,
  training_load     smallint,
  garmin_id         text,
  intervals_id      text,
  synced_at         timestamptz not null default now(),
  check (garmin_id is not null or intervals_id is not null)
);
create unique index if not exists activities_garmin on public.activities (user_id, garmin_id) where garmin_id is not null;
create unique index if not exists activities_intervals on public.activities (user_id, intervals_id) where intervals_id is not null;
create index if not exists activities_user_date on public.activities (user_id, performed_on);


-- =====================================================================
-- Row Level Security
-- Subqueries in a policy run under the user's own RLS, so
-- "exists (select 1 from X where id = ...)" means "a row of X this user
-- can see": their own, or a standard exercise.
-- =====================================================================
alter table public.exercises          enable row level security;
alter table public.blocks             enable row level security;
alter table public.planned_sessions   enable row level security;
alter table public.session_week_changes enable row level security;
alter table public.planned_exercises  enable row level security;
alter table public.sessions           enable row level security;
alter table public.sets               enable row level security;
alter table public.activities         enable row level security;

-- exercises: read standard + own; write own only.
drop policy if exists "exercises: read standard + own" on public.exercises;
create policy "exercises: read standard + own" on public.exercises
  for select to authenticated
  using (user_id is null or user_id = (select auth.uid()));
drop policy if exists "exercises: insert own" on public.exercises;
create policy "exercises: insert own" on public.exercises
  for insert to authenticated
  with check (user_id = (select auth.uid()));
drop policy if exists "exercises: update own" on public.exercises;
create policy "exercises: update own" on public.exercises
  for update to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
drop policy if exists "exercises: delete own" on public.exercises;
create policy "exercises: delete own" on public.exercises
  for delete to authenticated
  using (user_id = (select auth.uid()));

-- blocks: own rows.
drop policy if exists "blocks: own rows" on public.blocks;
create policy "blocks: own rows" on public.blocks
  for all to authenticated
  using (user_id = (select auth.uid()))
  with check (user_id = (select auth.uid()));

-- planned_sessions: own rows, in a block the user owns.
drop policy if exists "planned_sessions: own rows" on public.planned_sessions;
create policy "planned_sessions: own rows" on public.planned_sessions
  for all to authenticated
  using (user_id = (select auth.uid()))
  with check (
    user_id = (select auth.uid())
    and exists (select 1 from public.blocks b where b.id = planned_sessions.block_id)
  );

-- session_week_changes: the app only reads them (the coach writes them).
drop policy if exists "session_week_changes: read own" on public.session_week_changes;
create policy "session_week_changes: read own" on public.session_week_changes
  for select to authenticated
  using (user_id = (select auth.uid()));

-- planned_exercises: own rows, in the user's own planned session, using
-- an exercise the user can see.
drop policy if exists "planned_exercises: own rows" on public.planned_exercises;
create policy "planned_exercises: own rows" on public.planned_exercises
  for all to authenticated
  using (user_id = (select auth.uid()))
  with check (
    user_id = (select auth.uid())
    and exists (select 1 from public.planned_sessions ps where ps.id = planned_exercises.planned_session_id)
    and exists (select 1 from public.exercises e where e.id = planned_exercises.exercise_id)
  );

-- sessions: own rows, linked (if at all) to the user's own plan.
drop policy if exists "sessions: own rows" on public.sessions;
create policy "sessions: own rows" on public.sessions
  for all to authenticated
  using (user_id = (select auth.uid()))
  with check (
    user_id = (select auth.uid())
    and (sessions.planned_session_id is null
         or exists (select 1 from public.planned_sessions ps where ps.id = sessions.planned_session_id))
  );

-- sets: own rows, in the user's own session, using an exercise the user
-- can see, linked (if at all) to the user's own plan.
drop policy if exists "sets: own rows" on public.sets;
create policy "sets: own rows" on public.sets
  for all to authenticated
  using (user_id = (select auth.uid()))
  with check (
    user_id = (select auth.uid())
    and exists (select 1 from public.sessions s where s.id = sets.session_id)
    and exists (select 1 from public.exercises e where e.id = sets.exercise_id)
    and (sets.planned_exercise_id is null
         or exists (select 1 from public.planned_exercises pe where pe.id = sets.planned_exercise_id))
  );

-- activities: the app only reads them (the activity sync writes them, as the coach login).
drop policy if exists "activities: read own" on public.activities;
create policy "activities: read own" on public.activities
  for select to authenticated
  using (user_id = (select auth.uid()));

-- Explicit API grants (auto-grant is off). Signed-in users only; anon gets nothing.
grant select, insert, update, delete on
  public.exercises, public.blocks, public.planned_sessions,
  public.planned_exercises, public.sessions, public.sets
to authenticated;
grant select on public.session_week_changes, public.activities to authenticated;

-- The secret key (service_role) is used only by scripts/backup.py (read)
-- and scripts/restore_backup.py (add or reset rows; it never deletes).
grant select, insert, update on
  public.exercises, public.blocks, public.planned_sessions, public.session_week_changes,
  public.planned_exercises, public.sessions, public.sets, public.activities
to service_role;


-- =====================================================================
-- Seed: standard exercise library (user_id = NULL).
-- The SQL editor runs as an admin role, so these insert despite RLS.
-- Re-running skips names that already exist; to change an existing
-- standard exercise, write an update instead.
-- Cycling is not logged in Spotter (Garmin records it).
-- =====================================================================
insert into public.exercises (user_id, name, equipment, pattern, measure, per_side, load_increment, shoulder_note) values
  (null, 'Back Squat',                      'barbell',    'squat',           'reps', false, 5,   'Stands have no safeties: never grind a rep'),
  (null, 'Goblet Squat',                    'dumbbell',   'squat',           'reps', false, 5,   null),
  (null, 'Romanian Deadlift',               'barbell',    'hinge',           'reps', false, 5,   'Moderate load; stop if low back complains'),
  (null, 'Barbell Hip Thrust',              'barbell',    'hinge',           'reps', false, 10,  null),
  (null, 'Bulgarian Split Squat',           'dumbbell',   'lunge',           'reps', true,  5,   null),
  (null, 'Walking Lunge',                   'dumbbell',   'lunge',           'reps', true,  5,   null),
  (null, 'Flat Dumbbell Bench Press',       'dumbbell',   'push_horizontal', 'reps', false, 5,   'Stop 3+ reps short of failure; pain <=3/10'),
  (null, 'Barbell Floor Press',             'barbell',    'push_horizontal', 'reps', false, 5,   'Stop 3+ reps short of failure; pain <=3/10'),
  (null, 'Seated Dumbbell Overhead Press',  'dumbbell',   'push_vertical',   'reps', false, 5,   'Keep light; pain <=3/10'),
  (null, 'One-Arm Dumbbell Row',            'dumbbell',   'pull_horizontal', 'reps', true,  5,   null),
  (null, 'Barbell Bent-Over Row',           'barbell',    'pull_horizontal', 'reps', false, 5,   null),
  (null, 'Chest-Supported Dumbbell Row',    'dumbbell',   'pull_horizontal', 'reps', false, 5,   null),
  (null, 'Dumbbell Lateral Raise',          'dumbbell',   'shoulders',       'reps', false, 2.5, 'Very light only'),
  (null, 'Dumbbell Curl',                   'dumbbell',   'arms',            'reps', false, 2.5, null),
  (null, 'Hammer Curl',                     'dumbbell',   'arms',            'reps', false, 2.5, null),
  (null, 'Dumbbell Triceps Kickback',       'dumbbell',   'arms',            'reps', true,  2.5, null),
  (null, 'Lying Dumbbell Triceps Extension','dumbbell',   'arms',            'reps', false, 2.5, 'Avoid overhead variations'),
  (null, 'Standing Calf Raise',             'dumbbell',   'calves',          'reps', false, 5,   null),
  (null, 'Dead Bug',                        'bodyweight', 'core',            'reps', true,  0,   null),
  (null, 'Plank',                           'bodyweight', 'core',            'time', false, 0,   null),
  (null, 'Hip Mobility Warm-up',            'bodyweight', 'mobility',        'time', false, 0,   'Hip flexor stretch, 90/90, glute bridges, ~5 min')
on conflict (name) where user_id is null do nothing;

-- Details of the standard exercises (added 2026-12-31): per side or total,
-- how many dumbbells, other gear, how to do it. Re-running sets these again,
-- so change them here. The mobility warm-ups have no how_to.
update public.exercises e
set per_side = d.per_side, dumbbells = d.dumbbells, gear = d.gear, how_to = d.how_to
from (values
  ('Back Squat', false, null::smallint, '{"squat stands"}'::text[],
   'Bar across the upper back, feet about shoulder width. Brace, sit down between the hips with knees following the toes, then drive up through the whole foot.'),
  ('Goblet Squat', false, 1, null,
   'Hold one dumbbell upright against the chest with both hands. Sit down between the hips with elbows inside the knees and chest up, then drive up through the whole foot.'),
  ('Romanian Deadlift', false, null, null,
   'Start standing with the bar at the thighs, knees slightly bent. Push the hips back and slide the bar down the legs with a flat back until the hamstrings are tight, then drive the hips forward.'),
  ('Barbell Hip Thrust', false, null, '{bench}',
   'Upper back on the edge of the bench, bar over the hips (use padding), feet flat. Drive the hips up until the body is level from shoulders to knees, squeeze the glutes, then lower.'),
  ('Bulgarian Split Squat', true, 2, '{bench}',
   'A dumbbell in each hand, back foot on the bench, front foot well forward. Lower straight down until the front thigh is about level, then push up through the front foot. Finish one leg, then switch.'),
  ('Walking Lunge', true, 2, null,
   'A dumbbell in each hand. Step forward and lower until the back knee is just above the floor, then push through the front foot into the next step. Alternate legs.'),
  ('Flat Dumbbell Bench Press', false, 2, '{bench}',
   'Lie flat with shoulder blades pulled together and a dumbbell in each hand. Lower beside the chest with elbows about 45 degrees from the body, then press up.'),
  ('Barbell Floor Press', false, null, null,
   'Lie on the floor with the bar over the chest. Lower until the upper arms rest lightly on the floor, pause, then press up. Keep elbows about 45 degrees from the body.'),
  ('Seated Dumbbell Overhead Press', false, 2, '{bench}',
   'Sit tall with a dumbbell in each hand at shoulder height, elbows slightly in front of the body. Press up without arching the back, then lower under control.'),
  ('One-Arm Dumbbell Row', true, 1, '{bench}',
   'One hand and knee on the bench, back flat, dumbbell in the other hand. Pull the elbow toward the hip, then lower until the arm is straight. Finish one arm, then switch.'),
  ('Barbell Bent-Over Row', false, null, null,
   'Hinge at the hips with a flat back, bar hanging at arm''s length. Pull the bar to the lower ribs, then lower without letting the back move.'),
  ('Chest-Supported Dumbbell Row', false, 2, '{bench}',
   'Lie chest down on a raised bench with a dumbbell in each hand. Pull the elbows back toward the hips, squeeze the shoulder blades, then lower until the arms are straight.'),
  ('Dumbbell Lateral Raise', false, 2, null,
   'A light dumbbell in each hand, elbows slightly bent. Raise out to the sides and slightly forward, no higher than the shoulders, then lower slowly.'),
  ('Dumbbell Curl', false, 2, null,
   'A dumbbell in each hand, palms forward, elbows by the sides. Curl up without swinging, then lower until the arms are straight.'),
  ('Hammer Curl', false, 2, null,
   'A dumbbell in each hand, palms facing each other, elbows by the sides. Curl up without swinging, then lower until the arms are straight.'),
  ('Dumbbell Triceps Kickback', true, 1, null,
   'Hinge forward with a flat back and the upper arm level beside the body. Straighten the elbow behind you, pause, then bend back to 90 degrees. Finish one arm, then switch.'),
  ('Lying Dumbbell Triceps Extension', false, 2, '{bench}',
   'Lie flat with a dumbbell in each hand, arms straight above the shoulders, palms facing each other. Bend only at the elbows to lower beside the head, then straighten.'),
  ('Standing Calf Raise', false, 2, null,
   'A dumbbell in each hand, standing tall. Rise as high as possible onto the balls of the feet, pause, then lower slowly.'),
  ('Dead Bug', true, null, null,
   'Lie on your back, arms up, knees bent over the hips. Lower one arm and the opposite leg toward the floor with the low back pressed down, return, then switch sides.'),
  ('Plank', false, null, null,
   'Forearms on the floor, elbows under the shoulders, body in one straight line. Squeeze the glutes and abs and keep breathing.')
) as d (name, per_side, dumbbells, gear, how_to)
where e.user_id is null and e.name = d.name;
