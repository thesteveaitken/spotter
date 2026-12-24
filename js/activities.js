// activities.js: rides done outside the app (recorded by Garmin and intervals.icu), shown in
// the week strip, the day view and Plan. The coach function's activity sync copies a summary
// of each ride into the activities table (supabase/functions/coach/activities.ts); the app
// only reads the table. It asks for a sync when the app opens and when it comes back to the
// front, at most every SYNC_GAP_MS, and redraws if anything changed. Failures are quiet:
// rides already stored still show.

const SYNC_GAP_MS = 5 * 60 * 1000;
let lastSyncAt = 0;      // when the last sync was asked for (Infinity: not set up for this account)
let syncRunning = false;

function resetActivitiesState() {
  lastSyncAt = 0;
}

const ACTIVITY_COLUMNS = 'id, sport, performed_on, started_at, name, indoor, moving_seconds, distance_m, elevation_gain_m, ' +
  'avg_hr, max_hr, calories, avg_power, normalized_power, training_load';

const activitiesBetween = (from, to) => must(sb.from('activities')
  .select(ACTIVITY_COLUMNS)
  .gte('performed_on', from).lte('performed_on', to)
  .order('started_at'));

async function syncActivities() {
  if (!user || syncRunning || Date.now() - lastSyncAt < SYNC_GAP_MS) return;
  lastSyncAt = Date.now();
  syncRunning = true;
  try {
    const { data, error } = await sb.functions.invoke('coach/sync-activities', { method: 'POST' });
    if (error) {
      // 403: no sync for this account (its Garmin isn't linked); don't ask again this visit.
      if (error.context?.status === 403) lastSyncAt = Infinity;
      throw error;
    }
    if (data && (data.added || data.updated || data.removed)) refreshActivities();
  } catch (e) {
    console.warn('Activity sync:', e);
  } finally {
    syncRunning = false;
  }
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') syncActivities();
});

// New or changed rides: redraw the workout view (never during a live workout).
function refreshActivities() {
  if (live || $('view-workout').hidden) return;
  reloadWeekActivities();
}

// "62 min", "1 h 05".
function fmtMoving(secs) {
  const m = Math.round(secs / 60);
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${pad2(m % 60)}`;
}

// The ride's stats as [label-free value, label] pairs, in reading order; missing ones left out.
function activityStats(a) {
  const km = a.distance_m != null ? (a.distance_m / 1000).toFixed(1) : null;
  return [
    a.moving_seconds != null && [fmtMoving(a.moving_seconds), ''],
    km && [km, 'km'],
    a.avg_power != null && [a.avg_power, 'W'],
    a.normalized_power != null && [a.normalized_power, 'W NP'],
    a.avg_hr != null && [a.avg_hr, 'avg HR'],
    a.max_hr != null && [a.max_hr, 'max HR'],
    a.calories != null && [a.calories, 'kcal'],
    a.elevation_gain_m != null && [a.elevation_gain_m, 'm climbed'],
    a.training_load != null && [a.training_load, 'load'],
  ].filter(Boolean);
}

// A short spoken/plain summary: "62 min, 9.5 km, 202 W".
function activityShort(a) {
  return activityStats(a).slice(0, 3).map(([v, u]) => `${v}${u ? ` ${u}` : ''}`).join(', ');
}
