// plan.js: loads the active block: its planned sessions and their planned exercises
// (each with its exercise from the library embedded as `exercise`), and the changes that
// apply to a single week. Screens read a week through weekPlan(), never plannedSessions.

let activeBlock = null;        // the user's active block, or null
let plannedSessions = [];      // planned sessions of the active block, in sort_order
let plannedBySession = new Map(); // planned_session_id -> planned exercises, in sort_order
let weekChanges = new Map();      // "<planned_session_id> <Monday>" -> its session_week_changes row

function resetPlanState() {
  activeBlock = null;
  plannedSessions = [];
  plannedBySession = new Map();
  weekChanges = new Map();
}

const DAY_NAMES = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']; // index = ISO day - 1
const dayName = dow => (dow ? DAY_NAMES[dow - 1] : 'Any day');

async function loadPlan() {
  resetPlanState();
  const blocks = await must(sb.from('blocks').select('id, name, start_date, weeks, notes').eq('is_active', true).limit(1));
  activeBlock = blocks[0] || null;
  if (!activeBlock) return;
  plannedSessions = await must(sb.from('planned_sessions')
    .select('id, label, day_of_week, is_optional, sort_order, notes, kind, only_week')
    .eq('block_id', activeBlock.id).order('sort_order'));
  if (!plannedSessions.length) return;
  const ids = plannedSessions.map(s => s.id);
  const [changes, rows] = await Promise.all([
    must(sb.from('session_week_changes')
      .select('planned_session_id, week_start, day_of_week, is_skipped, notes')
      .in('planned_session_id', ids)),
    must(sb.from('planned_exercises')
      .select('id, planned_session_id, exercise_id, sort_order, sets, rep_min, rep_max, target_rir, start_load, rest_seconds, superset_group, notes, warmups, ' +
              'exercise:exercises(id, name, equipment, pattern, measure, per_side, load_increment, shoulder_note)')
      .in('planned_session_id', ids)
      .order('sort_order')),
  ]);
  for (const c of changes) weekChanges.set(`${c.planned_session_id} ${c.week_start}`, c);
  for (const s of plannedSessions) plannedBySession.set(s.id, []);
  for (const r of rows) plannedBySession.get(r.planned_session_id).push(r);
}

// Every exercise id in the plan (for the history query).
function planExerciseIds() {
  const ids = new Set();
  for (const list of plannedBySession.values()) for (const pe of list) ids.add(pe.exercise_id);
  return [...ids];
}

// A planned ride: no exercises; recorded on the watch, not in the app.
const isRide = p => p.kind === 'ride';

// The block's weeks as ISO weeks (Mon–Sun): the Monday of each, first to last.
// Week 1 is the week start_date falls in; days before start_date aren't part of the block.
function blockWeeks() {
  const first = weekOf(activeBlock.start_date);
  return Array.from({ length: activeBlock.weeks }, (_, i) => addDays(first, i * 7));
}

// The block's last day (the Sunday of its last week).
const blockEnd = () => addDays(blockWeeks()[activeBlock.weeks - 1], 6);
// Whether a date is within the active block (planned sessions apply only then).
const inBlock = date => !!activeBlock && date >= activeBlock.start_date && date <= blockEnd();

// The planned sessions of one week (given its Monday), in sort_order: the repeating ones and
// those for this week only, with the week's changes applied. A changed one is a copy with
// this week's day_of_week and notes, plus `movedFrom` (its usual day, if moved) or `skipped`
// (kept in the list, on its usual day, so the Plan view can say so).
function weekPlan(monday) {
  return plannedSessions.filter(p => !p.only_week || p.only_week === monday).map(p => {
    const c = weekChanges.get(`${p.id} ${monday}`);
    if (!c) return p;
    const day = c.day_of_week ?? p.day_of_week;
    return { ...p, day_of_week: day, notes: c.notes ?? p.notes, skipped: c.is_skipped,
      movedFrom: day !== p.day_of_week ? p.day_of_week : null };
  });
}

// The active block's planned sessions on a date (skipped ones left out), in sort_order.
const plannedOn = date => (inBlock(date)
  ? weekPlan(weekOf(date)).filter(p => !p.skipped && p.day_of_week === isoDow(dayStart(date))) : []);
// A week's sessions with no set day, given its Monday.
const anyDayIn = monday => weekPlan(monday).filter(p => !p.skipped && !p.day_of_week);

// How a planned session differs this week: "moved from Fri", "this week only" or ''.
const weekNote = p => (p.movedFrom ? `moved from ${dayName(p.movedFrom)}` : p.only_week ? 'this week only' : '');

// "week 2 of 6", "starts Dec 16" or "finished (6 weeks)", for a date (default today).
function blockWeekText(date = todayStr()) {
  if (date < activeBlock.start_date) return `starts ${fmtDate(activeBlock.start_date)}`;
  const week = blockWeeks().indexOf(weekOf(date)) + 1;
  if (!week) return `finished (${activeBlock.weeks} weeks)`;
  return `week ${week} of ${activeBlock.weeks}`;
}
