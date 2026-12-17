// workout.js: the workout view: one planned session with each exercise's targets.
// Opens on today's planned session (or a rest-day panel); any session of the block
// can be picked and started today ("shifting happens by doing").

let selectedSessionId = null; // planned session shown; null = today's rest-day panel
let todaySessions = [];       // today's performed sessions: an open one is resumed, finished ones show "done today"
let resumeDismissed = null;   // id of an open session the person left with "Back to plan" (don't auto-resume it again)

function resetWorkoutState() {
  selectedSessionId = null;
  todaySessions = [];
  resumeDismissed = null;
}

// Today's unfinished workout (no shoulder pain recorded yet) for a session of the active plan.
const openSessionToday = () => todaySessions.find(s => s.shoulder_pain == null && plannedBySession.has(s.planned_session_id)) || null;
// A planned session worked on today (finished or still open): it counts as today's,
// whatever day it was planned for ("shifting happens by doing").
const doneOrOpenToday = id => todaySessions.some(s => s.planned_session_id === id);

// The latest finished workout today for a planned session (todaySessions is newest first), or null.
const doneToday = plannedSessionId => todaySessions.find(s => s.shoulder_pain != null && s.planned_session_id === plannedSessionId) || null;

const SEC_PER_REP = 4;    // estimate: time per rep
const SET_SETUP = 20;     // estimate: getting into position, per set
const CHANGEOVER = 60;    // estimate: moving to the next exercise or superset

async function loadWorkoutView() {
  const body = $('workoutBody');
  body.innerHTML = '<p class="dim pad">Loading…</p>';
  show($('startBar'), false);
  let open = null;
  try {
    await loadPlan();
    todaySessions = await must(sb.from('sessions')
      .select(SESSION_LIST_COLUMNS)
      .eq('performed_on', todayStr()).order('started_at', { ascending: false }));
    open = openSessionToday();
    // The open workout's own sets must not count as "last time" for its targets.
    await loadHistory(planExerciseIds(), open?.id);
  } catch (e) {
    console.error(e);
    body.innerHTML = '<p class="form-error pad">Could not load the plan. Reload to try again.</p>';
    return;
  }
  if (open && !live && resumeDismissed !== open.id) {
    try {
      if (await resumeLive(open)) return;
    } catch (e) {
      console.error(e);
      showToast('Could not reopen the workout in progress.');
    }
  }
  if (open) selectedSessionId = open.planned_session_id;
  if (!plannedSessions.some(s => s.id === selectedSessionId)) {
    selectedSessionId = sessionForDow(isoDow(new Date()))?.id
      ?? todaySessions.find(x => plannedSessions.some(p => p.id === x.planned_session_id))?.planned_session_id
      ?? null;
  }
  renderWorkout();
}

function selectSession(id) {
  selectedSessionId = id;
  renderWorkout();
  window.scrollTo(0, 0);
}

function renderWorkout() {
  renderSessionPicker();
  const body = $('workoutBody');
  if (!activeBlock || !plannedSessions.length) {
    show($('startBar'), false);
    body.innerHTML = `<section class="panel"><h2 class="panel-title">No active plan</h2>
      <p class="dim">Ask the coach for a block. Once it's loaded, today's workout shows here.</p></section>`;
    return;
  }
  const s = plannedSessions.find(x => x.id === selectedSessionId);
  if (!s) { renderRestDay(); return; }

  const list = plannedBySession.get(s.id) || [];
  const targets = new Map(list.map(pe => [pe.id, targetsFor(pe)]));
  const until = s.day_of_week ? daysUntilDow(s.day_of_week) : null;
  // Planned for another day but done (or started) today: say when it was planned.
  const movedHere = until !== 0 && doneOrOpenToday(s.id);
  const when = movedHere ? '' : until === 0 ? 'today' : until == null ? '' : `next: ${relDays(until)}`;
  const day = movedHere ? (s.day_of_week ? `Planned ${dayName(s.day_of_week)}` : 'Done today') : dayName(s.day_of_week);
  const meta = [day, when, s.is_optional ? 'optional' : ''].filter(Boolean).join(' · ');
  const done = doneToday(s.id);

  body.innerHTML = `
    <section class="session-head">
      <p class="label">${escapeHtml(blockWeekLabel())}</p>
      <h2 class="session-title">${escapeHtml(s.label)}</h2>
      <p class="session-meta"><span>${escapeHtml(meta)}</span><span class="num">~${estimateMinutes(list, targets)} min</span></p>
      ${s.notes ? `<p class="dim">${escapeHtml(s.notes)}</p>` : ''}
    </section>
    ${done ? donePanel(done) : ''}
    <ol class="ex-list">${list.map(pe => exerciseRow(pe, targets.get(pe.id), list)).join('')}</ol>
    ${done ? '<button class="btn-quiet again-btn" data-start-again>Do it again</button>' : ''}`;

  // Done today: no big Start button (it read as the next thing to do); "Do it again" sits below the list.
  $('startBtn').textContent = until === 0 ? 'Start workout' : 'Start it today';
  show($('startBar'), !done);
  showResumeBar();
}

// "Done today" summary at the top of a session finished today; opens the logged workout.
function donePanel(w) {
  const n = setCount(w);
  const facts = [durationText(w), `${n} set${n === 1 ? '' : 's'}`].filter(Boolean).join(' · ');
  return `<button class="row-btn done-panel" data-past="${w.id}" data-from="workout">
      <span class="row-main"><span aria-hidden="true">✓ </span>Done today</span>
      <span class="row-sub">${facts} · Shoulder <span class="num">${w.shoulder_pain}</span> · Effort <span class="num">${w.session_rpe}</span></span>
    </button>`;
}

// A workout left open today: the Start bar becomes "Resume", whatever is shown.
function showResumeBar() {
  const open = openSessionToday();
  if (!open || live) return;
  const label = plannedSessions.find(p => p.id === open.planned_session_id)?.label || 'workout';
  $('startBtn').textContent = `Resume ${label}`;
  show($('startBar'));
}

function renderRestDay() {
  show($('startBar'), false);
  const upcoming = plannedSessions
    .filter(s => s.day_of_week)
    .map(s => ({ s, until: daysUntilDow(s.day_of_week) }))
    .filter(x => x.until > 0)
    .sort((a, b) => a.until - b.until);
  const floating = plannedSessions.filter(s => !s.day_of_week);
  const row = (s, sub) => `<li><button class="row-btn" data-session="${s.id}">
      <span class="row-main">${escapeHtml(s.label)}${s.is_optional ? ' <span class="dim">· optional</span>' : ''}</span>
      <span class="row-sub">${escapeHtml(sub)}</span></button></li>`;
  $('workoutBody').innerHTML = `
    <section class="panel">
      <p class="label">Today · ${escapeHtml(dayName(isoDow(new Date())))}</p>
      <h2 class="panel-title">Rest day</h2>
      <p class="dim">Nothing planned today. Pick a session to see it, or to do it today.</p>
    </section>
    <p class="label pad-x">Next up</p>
    <ul class="rows">
      ${upcoming.map(x => row(x.s, `${dayName(x.s.day_of_week)} · ${relDays(x.until)}`)).join('')}
      ${floating.map(s => row(s, 'Any day')).join('')}
    </ul>`;
  showResumeBar();
}

// Chips: today's sessions first, labelled "Today" (the one planned for today's weekday,
// and any planned session worked on today); "Rest day" only when there is neither.
function renderSessionPicker() {
  const todayDow = isoDow(new Date());
  const isToday = s => s.day_of_week === todayDow || doneOrOpenToday(s.id);
  const today = plannedSessions.filter(isToday);
  const chips = [];
  if (!today.length && plannedSessions.length) chips.push(chip(null, 'Today', 'Rest day'));
  for (const s of today) chips.push(chip(s.id, 'Today', s.label));
  for (const s of plannedSessions.filter(x => !isToday(x))) chips.push(chip(s.id, dayName(s.day_of_week), s.label));
  $('sessionPicker').innerHTML = chips.join('');
}

function chip(id, day, label) {
  const on = id === selectedSessionId;
  return `<button class="chip${on ? ' on' : ''}" aria-pressed="${on}" data-session="${id ?? ''}">
    <span class="chip-day">${escapeHtml(day)}</span><span class="chip-label">${escapeHtml(label)}</span></button>`;
}

function exerciseRow(pe, t, list) {
  const ex = pe.exercise;
  const timed = ex.measure === 'time';
  const tag = supersetTag(pe, list);
  const unit = ex.equipment === 'dumbbell' ? 'lb each' : 'lb';
  const load = t.load != null ? ` <span class="nowrap"><span class="at">@</span> <span class="num">${fmtWeight(t.load)}</span> <span class="unit">${unit}</span></span>` : '';
  const cues = [
    pe.target_rir != null ? `Stop with ${pe.target_rir} in the tank` : '',
    ex.shoulder_note || '',
    pe.notes || '',
  ].filter(Boolean);
  const last = fmtLastSets(t.last, timed);
  return `<li class="ex">
    <div class="ex-head">
      ${tag ? `<span class="tag">${tag}</span>` : ''}
      <span class="ex-name">${escapeHtml(ex.name)}</span>
      ${ex.per_side ? '<span class="per">per side</span>' : ''}
    </div>
    <div class="ex-target">
      <span><span class="num">${fmtAmounts(t.amounts, timed)}</span>${timed ? '' : ' <span class="unit">reps</span>'}${load}</span>
      ${pe.rest_seconds ? `<span class="rest">rest <span class="num">${fmtSecs(pe.rest_seconds)}</span></span>` : ''}
    </div>
    ${t.notes.map(n => `<p class="ex-flag">${escapeHtml(n)}</p>`).join('')}
    ${warmupLine(pe, t, timed)}
    ${last ? `<p class="ex-last">Last time <span class="num">${escapeHtml(last)}</span></p>` : ''}
    ${cues.length ? `<p class="ex-cue">${cues.map(escapeHtml).join(' · ')}</p>` : ''}
  </li>`;
}

// "Warm-up 65×8 · 100×4" (weights from today's target), or '' when none are planned.
function warmupLine(pe, t, timed) {
  const w = warmupSets(pe, t);
  if (!w.length) return '';
  const list = w.map(x => `${x.weight != null ? `${fmtWeight(x.weight)}×` : ''}${fmtAmount(x.amount, timed)}`).join(' · ');
  const unit = !timed && w.every(x => x.weight == null) ? ' reps' : '';
  return `<p class="ex-last">Warm-up <span class="num">${escapeHtml(list)}</span>${unit}</p>`;
}

// "A1", "A2" for exercises in a superset (by order within the group), else ''.
function supersetTag(pe, list) {
  if (!pe.superset_group) return '';
  const group = list.filter(x => x.superset_group === pe.superset_group);
  return `${pe.superset_group}${group.indexOf(pe) + 1}`;
}

// Rough duration: work + setup per set, the rest after each set (in a superset, once
// per round, after the last member), and a changeover between exercises.
function estimateMinutes(list, targets) {
  let secs = 0;
  const groups = [];
  for (const pe of list) {
    const g = groups[groups.length - 1];
    if (pe.superset_group && g && g[0].superset_group === pe.superset_group) g.push(pe);
    else groups.push([pe]);
  }
  for (const g of groups) {
    const rounds = Math.max(...g.map(pe => pe.sets));
    for (const pe of g) {
      const timed = pe.exercise.measure === 'time';
      for (const w of warmupSets(pe, targets.get(pe.id))) secs += (timed ? w.amount : w.amount * SEC_PER_REP) + SET_SETUP + w.rest;
      for (const a of targets.get(pe.id).amounts) secs += (timed ? a : a * SEC_PER_REP) + (timed && pe.sets === 1 ? 0 : SET_SETUP);
    }
    secs += (rounds - 1) * (g[g.length - 1].rest_seconds || 0);
  }
  secs += (groups.length - 1) * CHANGEOVER;
  return Math.max(1, Math.round(secs / 60));
}

const blockWeekLabel = () => `${activeBlock.name} · ${blockWeekText()}`;

const relDays = n => (n === 0 ? 'today' : n === 1 ? 'tomorrow' : `in ${n} days (${fmtDate(addDays(todayStr(), n))})`);

// One handler for every chip and row button that picks a session.
$('main').addEventListener('click', ev => {
  const b = ev.target.closest('[data-session]');
  if (b) selectSession(b.dataset.session || null);
});

$('main').addEventListener('click', ev => {
  if (ev.target.closest('[data-start-again]') && selectedSessionId) startLive(selectedSessionId);
});

$('startBtn').addEventListener('click', async () => {
  const open = openSessionToday();
  if (open) {
    resumeDismissed = null;
    try {
      if (!(await resumeLive(open))) showToast('Could not reopen the workout in progress.');
    } catch (e) {
      console.error(e);
      showToast('Could not reopen the workout in progress.');
    }
  } else if (selectedSessionId) {
    startLive(selectedSessionId);
  }
});
