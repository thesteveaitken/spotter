// progression.js: the double-progression rule (see CLAUDE.md), computed in the app.
// For each planned exercise it finds the most recent session with working sets for
// that exercise and works out the next targets: a load and an amount per set (reps,
// or seconds for timed exercises). Targets are defaults; the person can change them.

const DUMBBELLS = [2.5, 5, 10, 15, 20, 25, 30, 35, 40, 45, 50]; // the sizes Steve owns, lightest first
const DUMBBELL_MAX = DUMBBELLS[DUMBBELLS.length - 1];           // heaviest, per dumbbell
const BARBELL_STEP = 5;       // smallest barbell change: 2.5 lb plate on each side
const TIME_STEP = 5;          // seconds added per set for timed exercises
const SHOULDER_PATTERNS = ['push_horizontal', 'push_vertical', 'shoulders'];
const SHOULDER_PAIN_LIMIT = 3; // above this, no load increases for shoulder patterns

let lastSetsByExercise = new Map(); // exercise_id -> working sets of its most recent session, by set_number
let lastShoulderPain = null;        // shoulder_pain of the most recent finished session

function resetProgressionState() {
  lastSetsByExercise = new Map();
  lastShoulderPain = null;
}

// excludeSessionId: a workout in progress, whose own sets must not count as "last time".
async function loadHistory(exerciseIds, excludeSessionId = null) {
  resetProgressionState();
  const [sets, finished] = await Promise.all([
    exerciseIds.length
      ? must(sb.from('sets')
          .select('session_id, exercise_id, set_number, weight_lbs, reps, duration_seconds, completed_at')
          .in('exercise_id', exerciseIds).eq('is_warmup', false)
          .order('completed_at', { ascending: false }).limit(1000))
      : [],
    // Finished = shoulder pain recorded on the Finish screen.
    must(sb.from('sessions').select('shoulder_pain').not('shoulder_pain', 'is', null)
      .order('performed_on', { ascending: false }).order('started_at', { ascending: false }).limit(1)),
  ]);
  setHistory(sets.filter(s => s.session_id !== excludeSessionId), finished[0]?.shoulder_pain ?? null);
}

// Split from loadHistory so the rule can be tested without a database.
function setHistory(sets, shoulderPain) {
  lastSetsByExercise = new Map();
  const latestSession = new Map(); // exercise_id -> session_id of its newest working set
  for (const s of sets) { // newest first
    if (!latestSession.has(s.exercise_id)) latestSession.set(s.exercise_id, s.session_id);
    if (latestSession.get(s.exercise_id) !== s.session_id) continue;
    if (!lastSetsByExercise.has(s.exercise_id)) lastSetsByExercise.set(s.exercise_id, []);
    lastSetsByExercise.get(s.exercise_id).push({ ...s, weight_lbs: s.weight_lbs == null ? null : Number(s.weight_lbs) });
  }
  for (const list of lastSetsByExercise.values()) list.sort((a, b) => a.set_number - b.set_number);
  lastShoulderPain = shoulderPain;
}

// The heaviest owned dumbbell that is no heavier than w (the lightest one if w is below
// them all). 0 stays 0: no dumbbell.
function dumbbellAtMost(w) {
  return w > 0 ? DUMBBELLS.findLast(d => d <= w) ?? DUMBBELLS[0] : 0;
}

// How much weight one step is, for anything but dumbbells: BARBELL_STEP for every barbell
// lift, load_increment for other equipment.
function loadStep(ex) {
  return ex.equipment === 'barbell' ? BARBELL_STEP : Number(ex.load_increment) || 5;
}

// The weight one step up (dir 1) or down (dir -1) from w. Dumbbells step to the next owned
// size (below the lightest is 0; the heaviest is the top); anything else by loadStep().
function stepWeight(ex, w, dir) {
  if (ex.equipment !== 'dumbbell') return Math.max(0, w + dir * loadStep(ex));
  return dir > 0 ? DUMBBELLS.find(d => d > w) ?? DUMBBELL_MAX : DUMBBELLS.findLast(d => d < w) ?? 0;
}

// Targets for one planned exercise: { load, amounts: [per set], notes: [], last: [sets] }.
function targetsFor(pe) {
  const ex = pe.exercise;
  const timed = ex.measure === 'time';
  const amountOf = s => (timed ? s.duration_seconds : s.reps);
  const step = timed ? TIME_STEP : 1;
  const inc = Number(ex.load_increment) || 0;
  const last = lastSetsByExercise.get(pe.exercise_id) || [];
  const fill = n => Array(pe.sets).fill(n);
  const t = { load: pe.start_load == null ? null : Number(pe.start_load), amounts: fill(pe.rep_min), notes: [], last };

  const shoulderHold = SHOULDER_PATTERNS.includes(ex.pattern) && lastShoulderPain != null && lastShoulderPain > SHOULDER_PAIN_LIMIT;
  if (shoulderHold) t.notes.push(`Shoulder was ${lastShoulderPain}/10 last time: hold the weight or go lighter`);

  if (last.length) {
    const loads = last.map(s => s.weight_lbs).filter(w => w != null);
    t.load = loads.length ? Math.max(...loads) : null; // "last load" = heaviest working set
    const allTop = last.length >= pe.sets && last.every(s => (amountOf(s) ?? 0) >= pe.rep_max);
    if (!allTop) {
      // Rule 3: same load, each set's last amount + 1 step, capped at the top of the range.
      t.amounts = Array.from({ length: pe.sets }, (_, i) => {
        const s = last[i] || last[last.length - 1];
        return Math.min((amountOf(s) ?? pe.rep_min - step) + step, pe.rep_max);
      });
    } else if (t.load == null || inc <= 0) {
      // Unloaded and at the top of the range: hold there.
      t.amounts = fill(pe.rep_max);
      if (timed && ex.pattern !== 'mobility') t.notes.push('At max time: ask the coach for a harder variant');
    } else if (shoulderHold) {
      t.amounts = fill(pe.rep_max);
    } else if (ex.equipment === 'dumbbell' && t.load >= DUMBBELL_MAX) {
      t.amounts = fill(pe.rep_max);
      t.notes.push('At max weight: add reps or slow the lowering');
    } else {
      // Rule 2: every set reached the top: add weight, back to the bottom of the range.
      t.load = stepWeight(ex, t.load, 1);
      t.amounts = fill(pe.rep_min);
    }
  }
  // Mobility is a routine to complete, not something to build up: always the full time.
  if (timed && ex.pattern === 'mobility') t.amounts = fill(pe.rep_max);
  // Only owned sizes, rounding down (a planned or logged 17.5 becomes 15); this also caps at the heaviest.
  if (ex.equipment === 'dumbbell' && t.load != null) t.load = dumbbellAtMost(t.load);
  return t;
}

// The coach's warm-up sets for a planned exercise, from planned_exercises.warmups,
// worked out against today's targets `t`: [{ weight, amount, rest }]. The weight is
// pct of the target weight, rounded down to an owned dumbbell, or to a multiple of
// loadStep() for other equipment (never below the smallest); null for bodyweight. Malformed entries are left out.
function warmupSets(pe, t) {
  const list = Array.isArray(pe.warmups) ? pe.warmups : [];
  const inc = loadStep(pe.exercise);
  const roundDown = raw => (pe.exercise.equipment === 'dumbbell'
    ? dumbbellAtMost(raw) || DUMBBELLS[0]
    : Math.max(inc, Math.floor(raw / inc + 1e-9) * inc));
  return list.filter(w => Number(w?.reps) > 0).map(w => {
    let weight = null;
    if (t.load != null) {
      weight = Math.min(t.load, roundDown(t.load * (Number(w.pct) || 0) / 100));
    }
    return { weight, amount: Math.round(Number(w.reps)), rest: Math.max(0, Math.round(Number(w.rest) || 0)) };
  });
}

// ---------- Formatting ----------
const fmtWeight = w => (w == null ? '' : String(Number(w)));            // 40, 2.5
const fmtSecs = s => `${Math.floor(s / 60)}:${pad2(s % 60)}`;           // 0:45, 5:00
const fmtAmount = (n, timed) => (timed ? fmtSecs(n) : String(n));

// "3 × 10" when every set is the same, else "11 · 11 · 10"; one set is just "5:00".
function fmtAmounts(amounts, timed) {
  if (amounts.length === 1) return fmtAmount(amounts[0], timed);
  return amounts.every(a => a === amounts[0])
    ? `${amounts.length} × ${fmtAmount(amounts[0], timed)}`
    : amounts.map(a => fmtAmount(a, timed)).join(' · ');
}

// Last session's sets: "40 × 10 · 10 · 9", or "40×10 · 45×8" when the weight changed.
function fmtLastSets(sets, timed) {
  if (!sets.length) return '';
  const amt = s => fmtAmount((timed ? s.duration_seconds : s.reps) ?? 0, timed);
  const weights = sets.map(s => s.weight_lbs);
  if (weights.every(w => w === weights[0])) {
    const list = sets.map(amt).join(' · ');
    return weights[0] == null ? list : `${fmtWeight(weights[0])} × ${list}`;
  }
  return sets.map(s => (s.weight_lbs == null ? amt(s) : `${fmtWeight(s.weight_lbs)}×${amt(s)}`)).join(' · ');
}
