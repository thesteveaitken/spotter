// history.js: past workouts. A list grouped by week (newest first); tapping one
// shows what was logged against what was planned. Read-only for now.

let historySessions = []; // sessions as listed, newest first
let pastFrom = 'history';  // the view one past workout was opened from: 'history', 'plan' or 'workout' (Today)

function resetHistoryState() {
  historySessions = [];
  pastFrom = 'history';
}

// Columns for session lists (History and Plan), so either can open a past workout.
const SESSION_LIST_COLUMNS = 'id, planned_session_id, performed_on, started_at, ended_at, shoulder_pain, session_rpe, notes, planned:planned_sessions(label), sets(count)';

// A session already loaded by History or Plan.
const knownSession = id => historySessions.find(x => x.id === id) || overviewSessions.find(x => x.id === id)
  || todaySessions.find(x => x.id === id) || weekSessions.find(x => x.id === id);

const HISTORY_LIMIT = 200; // enough for a long while; paging can come later

// Switch between the top-level views (the live workout manages its own).
function showView(name) {
  for (const v of ['workout', 'plan', 'history', 'past']) show($(`view-${v}`), v === name);
  document.querySelectorAll('#menu [data-nav]').forEach(b => {
    const on = b.dataset.nav === (name === 'past' ? pastFrom : name);
    if (on) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
  });
  if (name !== 'workout') show($('startBar'), false);
  window.scrollTo(0, 0);
}

async function openHistory() {
  showView('history');
  const body = $('view-history');
  body.innerHTML = '<p class="dim pad">Loading…</p>';
  try {
    // sets(count) asks the database for each session's number of sets in the same query.
    historySessions = await must(sb.from('sessions')
      .select(SESSION_LIST_COLUMNS)
      .order('performed_on', { ascending: false })
      .order('started_at', { ascending: false })
      .limit(HISTORY_LIMIT));
  } catch (e) {
    console.error(e);
    body.innerHTML = '<p class="form-error pad">Could not load your history. Try again.</p>';
    return;
  }
  renderHistory();
}

const sessionLabel = s => s.planned?.label || 'Workout';
const setCount = s => s.sets?.[0]?.count ?? 0;
const isFinished = s => s.shoulder_pain != null;

function durationText(s) {
  if (!s.started_at || !s.ended_at) return '';
  const mins = Math.round((Date.parse(s.ended_at) - Date.parse(s.started_at)) / 60000);
  return mins >= 60 ? `${Math.floor(mins / 60)} h ${pad2(mins % 60)} min` : `${mins} min`;
}

function renderHistory() {
  const body = $('view-history');
  if (!historySessions.length) {
    body.innerHTML = `<section class="panel"><h2 class="panel-title">No workouts yet</h2>
      <p class="dim">Finished workouts show here, newest first.</p></section>`;
    return;
  }
  const thisWeek = weekOf(todayStr());
  const weeks = [];
  for (const s of historySessions) {
    const w = weekOf(s.performed_on);
    if (!weeks.length || weeks[weeks.length - 1].w !== w) weeks.push({ w, list: [] });
    weeks[weeks.length - 1].list.push(s);
  }
  body.innerHTML = weeks.map(({ w, list }) => `
    <h2 class="label pad-x">${w === thisWeek ? 'This week' : `Week of ${escapeHtml(fmtDate(w))}`} · ${list.length} workout${list.length > 1 ? 's' : ''}</h2>
    <ul class="rows">${list.map(historyRow).join('')}</ul>`).join('');
}

function historyRow(s) {
  const n = setCount(s);
  const facts = [durationText(s), `${n} set${n === 1 ? '' : 's'}`].filter(Boolean).join(' · ');
  const scores = isFinished(s)
    ? `Shoulder <span class="num">${s.shoulder_pain}</span> · Effort <span class="num">${s.session_rpe}</span>`
    : '<span class="warn">Not finished</span>';
  return `<li><button class="row-btn hist-row" data-past="${s.id}">
      <span class="hist-top"><span class="row-main">${escapeHtml(sessionLabel(s))}</span>
        <span class="row-sub num">${escapeHtml(dayName(isoDow(dayStart(s.performed_on))))} ${escapeHtml(fmtDate(s.performed_on))}</span></span>
      <span class="hist-bottom"><span class="row-sub">${facts}</span><span class="row-sub">${scores}</span></span>
    </button></li>`;
}

// ---------- One past workout ----------
async function openPastSession(id, from = 'history') {
  const s = knownSession(id);
  if (!s) return;
  pastFrom = from;
  showView('past');
  const body = $('view-past');
  body.innerHTML = '<p class="dim pad">Loading…</p>';
  let sets, planned;
  try {
    [sets, planned] = await Promise.all([
      must(sb.from('sets')
        .select('id, session_id, exercise_id, planned_exercise_id, set_number, weight_lbs, reps, duration_seconds, is_warmup, completed_at, exercise:exercises(name, measure, equipment, per_side)')
        .eq('session_id', id).order('completed_at')),
      s.planned_session_id
        ? must(sb.from('planned_exercises')
          .select('id, planned_session_id, sort_order, sets, rep_min, rep_max, superset_group, exercise:exercises(name, measure, equipment, per_side)')
          .eq('planned_session_id', s.planned_session_id).order('sort_order'))
        : Promise.resolve([]),
    ]);
  } catch (e) {
    console.error(e);
    body.innerHTML = `${backHtml()}<p class="form-error pad">Could not load this workout. Try again.</p>`;
    return;
  }
  sets = sets.filter(x => x.session_id === id);
  planned = planned.filter(pe => pe.planned_session_id === s.planned_session_id);
  renderPast(s, sets, planned);
}

const backHtml = () => `<button class="btn-quiet back-btn" data-nav="${pastFrom}">
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 18l-6-6 6-6"/></svg>
    ${{ plan: 'Plan', workout: selectedDate === todayStr() ? 'Today' : fmtDay(selectedDate) }[pastFrom] || 'History'}</button>`;

function renderPast(s, sets, planned) {
  // Planned exercises in plan order, each with its logged sets; then anything logged
  // that wasn't in the plan (or whose plan row has since been deleted).
  const used = new Set();
  const rows = planned.map(pe => {
    const mine = sets.filter(x => x.planned_exercise_id === pe.id);
    mine.forEach(x => used.add(x.id));
    return pastRow(pe.exercise, mine, pe, supersetTag(pe, planned));
  });
  const extra = sets.filter(x => !used.has(x.id));
  for (const exId of [...new Set(extra.map(x => x.exercise_id))]) {
    const mine = extra.filter(x => x.exercise_id === exId);
    rows.push(pastRow(mine[0].exercise, mine, null, ''));
  }
  const dur = durationText(s);
  const meta = [`${dayName(isoDow(dayStart(s.performed_on)))} ${fmtDate(s.performed_on)}`, dur].filter(Boolean).join(' · ');
  $('view-past').innerHTML = `
    ${backHtml()}
    <section class="session-head">
      <h2 class="session-title">${escapeHtml(sessionLabel(s))}</h2>
      <p class="session-meta"><span>${escapeHtml(meta)}</span><span class="num">${sets.length} set${sets.length === 1 ? '' : 's'}</span></p>
    </section>
    <section class="panel past-scores">
      ${isFinished(s)
        ? `<div><p class="label">Shoulder pain</p><p class="num score">${s.shoulder_pain}<span class="dim"> /10</span></p></div>
           <div><p class="label">Effort</p><p class="num score">${s.session_rpe}<span class="dim"> /10</span></p></div>`
        : `<p class="warn">Not finished: no shoulder pain or effort recorded.</p>
           <button class="btn-primary" data-resume="${s.id}">Resume to finish or discard</button>`}
      ${s.notes ? `<p class="past-notes">${escapeHtml(s.notes)}</p>` : ''}
    </section>
    <ol class="ex-list">${rows.join('') || '<li class="dim pad">No sets logged.</li>'}</ol>`;
}

function pastRow(ex, sets, pe, tag) {
  const timed = ex.measure === 'time';
  const unit = ex.equipment === 'dumbbell' ? 'lb each' : 'lb';
  const plan = pe
    ? `Plan ${pe.sets} × ${pe.rep_min === pe.rep_max ? fmtAmount(pe.rep_min, timed) : `${fmtAmount(pe.rep_min, timed)}–${fmtAmount(pe.rep_max, timed)}`}${timed ? '' : ' reps'}`
    : 'Not in the plan';
  const chips = sets.map(x => {
    const amt = fmtAmount((timed ? x.duration_seconds : x.reps) ?? 0, timed);
    const w = x.weight_lbs != null ? `${fmtWeight(Number(x.weight_lbs))}×` : '';
    return `<span class="chip-set done">${x.is_warmup ? '<span class="dim">W </span>' : ''}${w}${amt}</span>`;
  }).join('');
  const short = pe && sets.filter(x => !x.is_warmup).length < pe.sets;
  const anyWeight = sets.some(x => x.weight_lbs != null);
  return `<li class="ex">
    <div class="ex-head">
      ${tag ? `<span class="tag">${tag}</span>` : ''}
      <span class="ex-name">${escapeHtml(ex.name)}</span>
      ${ex.per_side ? '<span class="per">per side</span>' : ''}
    </div>
    <p class="dim">${escapeHtml(plan)}${anyWeight ? ` · weights in ${unit}` : ''}</p>
    ${sets.length ? `<div class="chip-sets">${chips}</div>` : '<p class="dim">Not done</p>'}
    ${sets.length && short ? `<p class="dim">${sets.filter(x => !x.is_warmup).length} of ${pe.sets} sets</p>` : ''}
  </li>`;
}

// Reopen an unfinished workout (any day) in the live view, to finish or discard it.
async function resumePast(id) {
  const s = knownSession(id);
  if (!s) return;
  try {
    await loadPlan();
    await loadHistory(planExerciseIds(), s.id);
    showView('workout');
    resumeDismissed = null;
    if (!(await resumeLive(s))) {
      showToast('Its planned session isn’t in the active block, so it can’t be reopened.');
      loadWorkoutView();
    }
  } catch (e) {
    console.error(e);
    showToast('Could not reopen the workout.');
  }
}

// Menu and logo nav (Today / Plan / History), the back button, and rows that open a past workout.
// The logo and menu's Today go to today; a back button returns to the day it came from.
document.addEventListener('click', ev => {
  const nav = ev.target.closest('[data-nav]');
  if (nav) {
    if (nav.dataset.nav === 'history') openHistory();
    else if (nav.dataset.nav === 'plan') openPlanOverview();
    else if (nav.closest('header')) openToday();
    else { showView('workout'); loadWorkoutView(); }
    return;
  }
  const row = ev.target.closest('[data-past]');
  if (row) openPastSession(row.dataset.past, row.dataset.from || 'history');
  const res = ev.target.closest('[data-resume]');
  if (res) resumePast(res.dataset.resume);
});
