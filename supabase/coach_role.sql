-- =====================================================================
-- Spotter: the coach's database login
-- A Postgres login ("coach") that the coach chat (Claude Desktop, through
-- a Postgres connector) uses to read workouts and write plans directly.
-- Run in the Supabase SQL editor after schema.sql. Safe to re-run.
--
-- A Postgres login has no app user (auth.uid() is null), so the app's
-- policies don't apply to it. It gets its own policies below, scoped to
-- the users listed for it in coach_links:
--   * sessions, sets: read only.
--   * exercises: read standard + linked users'; add or change the
--     linked users' own (never the standard library).
--   * blocks, planned_sessions: read, add, change; no delete (retire a
--     block with is_active = false).
--   * session_week_changes: read, add, change, delete (deleting one puts
--     that week back to the repeating plan).
--   * planned_exercises: read, add, change; delete only when no set was
--     logged against it (deleting one would unlink those sets, and
--     History would show them as unplanned).
--   * activities: read, add, change, delete. The app's activity sync
--     (supabase/functions/coach/activities.ts) keeps them in line with
--     Garmin and intervals.icu through this login; the coach only reads.
--   * Every write keeps ownership consistent: a planned session goes in a
--     block of the same user, a week change on a planned session of the
--     same user, a planned exercise in a planned session of
--     the same user, using a standard exercise or that user's own.
--   * Nothing else: no auth schema, no other tables, no deletes elsewhere.
--
-- Not in this file (no secrets or ids in the repo), run separately:
--   1. Password, in a query of its own, then delete it from the editor:
--        alter role coach password '...';
--   2. Link the coach to a user (look the user up by email):
--        insert into public.coach_links (role, user_id)
--        select 'coach', id from auth.users where email = 'someone@example.com'
--        on conflict do nothing;
--
-- The coach connects through the Session pooler as
-- coach.<project ref>, port 5432. Writes must set user_id explicitly:
-- (select user_id from public.coach_links) when one user is linked.
-- =====================================================================

-- The login. The password is set separately (see above).
do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'coach') then
    create role coach with login nobypassrls;
  end if;
end $$;
alter role coach connection limit 3;
alter role coach set statement_timeout = '30s';
grant usage on schema public to coach;


-- ---------------------------------------------------------------------
-- coach_links: which users each coach login may see. Rows are added
-- only in the SQL editor; a coach can read its own rows, nothing more.
-- ---------------------------------------------------------------------
create table if not exists public.coach_links (
  role        name not null,
  user_id     uuid not null references auth.users(id) on delete cascade,
  created_at  timestamptz not null default now(),
  primary key (role, user_id)
);
alter table public.coach_links enable row level security;

drop policy if exists "coach_links: own rows" on public.coach_links;
create policy "coach_links: own rows" on public.coach_links
  for select to coach
  using (role = current_user);

grant select on public.coach_links to coach;
-- Backups (scripts/backup.py) read it; restore can put it back.
grant select, insert, update on public.coach_links to service_role;


-- ---------------------------------------------------------------------
-- Policies for the coach. "Linked" = user_id in the coach's coach_links
-- rows. Subqueries run under the coach's own policies, so they only see
-- linked users' rows (and standard exercises).
-- ---------------------------------------------------------------------

-- exercises
drop policy if exists "coach: read exercises" on public.exercises;
create policy "coach: read exercises" on public.exercises
  for select to coach
  using (user_id is null
         or user_id in (select l.user_id from public.coach_links l where l.role = current_user));
drop policy if exists "coach: add exercises" on public.exercises;
create policy "coach: add exercises" on public.exercises
  for insert to coach
  with check (user_id in (select l.user_id from public.coach_links l where l.role = current_user));
drop policy if exists "coach: change exercises" on public.exercises;
create policy "coach: change exercises" on public.exercises
  for update to coach
  using (user_id in (select l.user_id from public.coach_links l where l.role = current_user))
  with check (user_id in (select l.user_id from public.coach_links l where l.role = current_user));

-- blocks
drop policy if exists "coach: read blocks" on public.blocks;
create policy "coach: read blocks" on public.blocks
  for select to coach
  using (user_id in (select l.user_id from public.coach_links l where l.role = current_user));
drop policy if exists "coach: add blocks" on public.blocks;
create policy "coach: add blocks" on public.blocks
  for insert to coach
  with check (user_id in (select l.user_id from public.coach_links l where l.role = current_user));
drop policy if exists "coach: change blocks" on public.blocks;
create policy "coach: change blocks" on public.blocks
  for update to coach
  using (user_id in (select l.user_id from public.coach_links l where l.role = current_user))
  with check (user_id in (select l.user_id from public.coach_links l where l.role = current_user));

-- planned_sessions: in a block of the same user.
drop policy if exists "coach: read planned_sessions" on public.planned_sessions;
create policy "coach: read planned_sessions" on public.planned_sessions
  for select to coach
  using (user_id in (select l.user_id from public.coach_links l where l.role = current_user));
drop policy if exists "coach: add planned_sessions" on public.planned_sessions;
create policy "coach: add planned_sessions" on public.planned_sessions
  for insert to coach
  with check (
    user_id in (select l.user_id from public.coach_links l where l.role = current_user)
    and exists (select 1 from public.blocks b
                where b.id = planned_sessions.block_id and b.user_id = planned_sessions.user_id)
  );
drop policy if exists "coach: change planned_sessions" on public.planned_sessions;
create policy "coach: change planned_sessions" on public.planned_sessions
  for update to coach
  using (user_id in (select l.user_id from public.coach_links l where l.role = current_user))
  with check (
    user_id in (select l.user_id from public.coach_links l where l.role = current_user)
    and exists (select 1 from public.blocks b
                where b.id = planned_sessions.block_id and b.user_id = planned_sessions.user_id)
  );

-- session_week_changes: on a planned session of the same user.
drop policy if exists "coach: read session_week_changes" on public.session_week_changes;
create policy "coach: read session_week_changes" on public.session_week_changes
  for select to coach
  using (user_id in (select l.user_id from public.coach_links l where l.role = current_user));
drop policy if exists "coach: add session_week_changes" on public.session_week_changes;
create policy "coach: add session_week_changes" on public.session_week_changes
  for insert to coach
  with check (
    user_id in (select l.user_id from public.coach_links l where l.role = current_user)
    and exists (select 1 from public.planned_sessions ps
                where ps.id = session_week_changes.planned_session_id and ps.user_id = session_week_changes.user_id)
  );
drop policy if exists "coach: change session_week_changes" on public.session_week_changes;
create policy "coach: change session_week_changes" on public.session_week_changes
  for update to coach
  using (user_id in (select l.user_id from public.coach_links l where l.role = current_user))
  with check (
    user_id in (select l.user_id from public.coach_links l where l.role = current_user)
    and exists (select 1 from public.planned_sessions ps
                where ps.id = session_week_changes.planned_session_id and ps.user_id = session_week_changes.user_id)
  );
drop policy if exists "coach: delete session_week_changes" on public.session_week_changes;
create policy "coach: delete session_week_changes" on public.session_week_changes
  for delete to coach
  using (user_id in (select l.user_id from public.coach_links l where l.role = current_user));

-- planned_exercises: in a planned session of the same user, using a
-- standard exercise or that user's own.
drop policy if exists "coach: read planned_exercises" on public.planned_exercises;
create policy "coach: read planned_exercises" on public.planned_exercises
  for select to coach
  using (user_id in (select l.user_id from public.coach_links l where l.role = current_user));
drop policy if exists "coach: add planned_exercises" on public.planned_exercises;
create policy "coach: add planned_exercises" on public.planned_exercises
  for insert to coach
  with check (
    user_id in (select l.user_id from public.coach_links l where l.role = current_user)
    and exists (select 1 from public.planned_sessions ps
                where ps.id = planned_exercises.planned_session_id and ps.user_id = planned_exercises.user_id)
    and exists (select 1 from public.exercises e
                where e.id = planned_exercises.exercise_id
                  and (e.user_id is null or e.user_id = planned_exercises.user_id))
  );
drop policy if exists "coach: change planned_exercises" on public.planned_exercises;
create policy "coach: change planned_exercises" on public.planned_exercises
  for update to coach
  using (user_id in (select l.user_id from public.coach_links l where l.role = current_user))
  with check (
    user_id in (select l.user_id from public.coach_links l where l.role = current_user)
    and exists (select 1 from public.planned_sessions ps
                where ps.id = planned_exercises.planned_session_id and ps.user_id = planned_exercises.user_id)
    and exists (select 1 from public.exercises e
                where e.id = planned_exercises.exercise_id
                  and (e.user_id is null or e.user_id = planned_exercises.user_id))
  );
drop policy if exists "coach: delete unlogged planned_exercises" on public.planned_exercises;
create policy "coach: delete unlogged planned_exercises" on public.planned_exercises
  for delete to coach
  using (
    user_id in (select l.user_id from public.coach_links l where l.role = current_user)
    and not exists (select 1 from public.sets s where s.planned_exercise_id = planned_exercises.id)
  );

-- activities: written by the activity sync (through this login), linked users' rows only.
drop policy if exists "coach: read activities" on public.activities;
create policy "coach: read activities" on public.activities
  for select to coach
  using (user_id in (select l.user_id from public.coach_links l where l.role = current_user));
drop policy if exists "coach: add activities" on public.activities;
create policy "coach: add activities" on public.activities
  for insert to coach
  with check (user_id in (select l.user_id from public.coach_links l where l.role = current_user));
drop policy if exists "coach: change activities" on public.activities;
create policy "coach: change activities" on public.activities
  for update to coach
  using (user_id in (select l.user_id from public.coach_links l where l.role = current_user))
  with check (user_id in (select l.user_id from public.coach_links l where l.role = current_user));
drop policy if exists "coach: delete activities" on public.activities;
create policy "coach: delete activities" on public.activities
  for delete to coach
  using (user_id in (select l.user_id from public.coach_links l where l.role = current_user));

-- sessions, sets: read only.
drop policy if exists "coach: read sessions" on public.sessions;
create policy "coach: read sessions" on public.sessions
  for select to coach
  using (user_id in (select l.user_id from public.coach_links l where l.role = current_user));
drop policy if exists "coach: read sets" on public.sets;
create policy "coach: read sets" on public.sets
  for select to coach
  using (user_id in (select l.user_id from public.coach_links l where l.role = current_user));


-- ---------------------------------------------------------------------
-- Table grants (auto-grant is off). Policies above narrow them to rows.
-- ---------------------------------------------------------------------
grant select on
  public.exercises, public.blocks, public.planned_sessions,
  public.planned_exercises, public.sessions, public.sets
to coach;
grant insert, update on
  public.exercises, public.blocks, public.planned_sessions, public.planned_exercises
to coach;
grant delete on public.planned_exercises to coach;
grant select, insert, update, delete on public.session_week_changes, public.activities to coach;
