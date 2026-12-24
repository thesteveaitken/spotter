// workout.js: the workout view: a week strip (Mon–Sun) with one day selected, and that
// day's workouts: what was done, what's planned (with each exercise's targets), planned
// rides, or a rest day. Opens on today. Any planned session can be started today
// ("shifting happens by doing": it then counts as done on the day it was done).

let selectedDate = todayStr(); // the day shown (local YYYY-MM-DD); the strip shows its week
let selectedSessionId = null;  // planned session picked to show in detail; null = the day's own
let shownSessionId = null;     // planned session shown in detail now (what Start starts), or null
let weekSessions = [];         // performed sessions in the shown week, oldest first
let weekActivities = [];       // rides (from Garmin / intervals.icu) in the shown week, oldest first
let todaySessions = [];        // today's performed sessions: an open one is resumed, finished ones show "done today"
let resumeDismissed = null;    // id of an open session the person left with "Back to plan" (don't auto-resume it again)
let weekLoad = 0;              // bumped per week fetch, so a slow older fetch can't overwrite a newer one

function resetWorkoutState() {
  selectedDate = todayStr();
  selectedSessionId = null;
  shownSessionId = null;
  weekSessions = [];
  weekActivities = [];
  todaySessions = [];
  resumeDismissed = null;
}

// Today's unfinished workout (no shoulder pain recorded yet) for a session of the active plan.
const openSessionToday = () => todaySessions.find(s => s.shoulder_pain == null && plannedBySession.has(s.planned_session_id)) || null;

// The latest finished workout today for a planned session (todaySessions is newest first), or null.
const doneToday = plannedSessionId => todaySessions.find(s => s.shoulder_pain != null && s.planned_session_id === plannedSessionId) || null;

const SEC_PER_REP = 4;    // estimate: time per rep
const SET_SETUP = 20;     // estimate: getting into position, per set
const CHANGEOVER = 60;    // estimate: moving to the next exercise or superset

const sessionsBetween = (from, to) => must(sb.from('sessions')
  .select(SESSION_LIST_COLUMNS)
  .gte('performed_on', from).lte('performed_on', to)
  .order('performed_on').order('started_at'));

// The performed sessions and rides of the selected date's week.
async function loadWeek() {
  const n = ++weekLoad;
  const monday = weekOf(selectedDate);
  const [rows, acts] = await Promise.all([sessionsBetween(monday, addDays(monday, 6)), activitiesBetween(monday, addDays(monday, 6))]);
  if (n === weekLoad) { weekSessions = rows; weekActivities = acts; }
}

// After a sync brought new or changed rides: reload this week's and redraw.
async function reloadWeekActivities() {
  const n = weekLoad;
  const monday = weekOf(selectedDate);
  try {
    const acts = await activitiesBetween(monday, addDays(monday, 6));
    if (n !== weekLoad || live || $('view-workout').hidden) return;
    weekActivities = acts;
    renderWorkout();
  } catch (e) {
    console.warn('Could not reload rides:', e);
  }
}

// Today, from the logo or the menu.
function openToday() {
  selectedDate = todayStr();
  selectedSessionId = null;
  showView('workout');
  loadWorkoutView();
}

async function loadWorkoutView() {
  const body = $('workoutBody');
  body.innerHTML = '<p class="dim pad">Loading…</p>';
  show($('startBar'), false);
  let open = null;
  try {
    await loadPlan();
    const today = todayStr();
    const [todays] = await Promise.all([sessionsBetween(today, today), loadWeek()]);
    todaySessions = todays.reverse(); // newest first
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
  renderWorkout();
}

// Show another day. Another week's workouts are fetched first.
async function selectDate(date, sessionId = null) {
  const sameWeek = weekOf(date) === weekOf(selectedDate);
  selectedDate = date;
  selectedSessionId = sessionId;
  if (!sameWeek) {
    weekSessions = [];
    weekActivities = [];
    renderStrip();
    try {
      await loadWeek();
    } catch (e) {
      console.error(e);
      showToast('Could not load that week. Try again.');
      weekSessions = [];
    }
  }
  if (date === selectedDate) renderWorkout(); // unless another day was picked meanwhile
}

// The previous or next week, on the same weekday (on today, if that week has it).
function shiftWeek(n) {
  const date = addDays(selectedDate, 7 * n);
  const today = todayStr();
  selectDate(weekOf(date) === weekOf(today) ? today : date);
}

function selectSession(id) {
  selectedSessionId = id;
  renderWorkout();
  window.scrollTo(0, 0);
}

// ---------- One day ----------

// What a date holds: workouts done that day, and the planned sessions for its weekday,
// each with a state: ride, done / open (worked on that day), moved (worked on another
// day that week), missed / skipped (optional) once its week is over, or todo (an earlier
// day's session can still be done that week, as in the Plan view).
function dayInfo(date) {
  const today = todayStr();
  const performed = weekSessions.filter(s => s.performed_on === date);
  const items = plannedOn(date).map(p => {
    const mine = weekSessions.filter(s => s.planned_session_id === p.id);
    const here = mine.filter(s => s.performed_on === date);
    const elsewhere = mine.filter(s => s.performed_on !== date);
    let state;
    if (isRide(p)) state = 'ride';
    else if (here.length) state = here.some(isFinished) ? 'done' : 'open';
    else if (elsewhere.length) state = 'moved';
    else if (addDays(weekOf(date), 6) < today) state = p.is_optional ? 'skipped' : 'missed';
    else state = 'todo';
    return { p, state, elsewhere };
  });
  const activities = weekActivities.filter(a => a.performed_on === date);
  return { performed, items, activities };
}

// Planned sessions that can be shown in detail on a date: its own not yet done (or, today,
// worked on today), then, today, any other planned session worked on today.
function focusCandidates(date, info) {
  const today = todayStr();
  const ids = info.items
    .filter(it => ['todo', 'missed', 'skipped'].includes(it.state) || (date === today && ['done', 'open'].includes(it.state)))
    .map(it => it.p.id);
  if (date === today) {
    for (const s of info.performed) {
      if (plannedBySession.has(s.planned_session_id) && !ids.includes(s.planned_session_id)) ids.push(s.planned_session_id);
    }
  }
  return ids;
}

function renderWorkout() {
  renderStrip();
  const body = $('workoutBody');
  show($('startBar'), false);
  shownSessionId = null;
  if (!activeBlock || !plannedSessions.length) {
    body.innerHTML = `<section class="panel"><h2 class="panel-title">No active plan</h2>
      <p class="dim">Ask the coach for a block. Once it's loaded, today's workout shows here.</p></section>`;
    showResumeBar();
    return;
  }
  const date = selectedDate;
  const today = todayStr();
  const info = dayInfo(date);
  const candidates = focusCandidates(date, info);
  // As planned this week; a session from another week (e.g. done today) falls back to its usual form.
  const week = weekPlan(weekOf(date));
  const find = id => week.find(p => p.id === id) || plannedSessions.find(p => p.id === id);
  const picked = find(selectedSessionId);
  const focus = (picked && !isRide(picked) ? picked : find(candidates[0])) || null;
  shownSessionId = focus?.id ?? null;

  const parts = [];
  // Workouts done that day (today's for the shown session go inside its section).
  for (const s of info.performed) {
    if (date === today && focus && s.planned_session_id === focus.id) continue;
    parts.push(performedPanel(s));
  }
  // Rides done that day; a ride planned that day goes with the first of them.
  const plannedRides = info.items.filter(it => it.state === 'ride').map(it => it.p);
  info.activities.forEach((a, i) => parts.push(activityPanel(a, i === 0 ? plannedRides : [])));
  if (focus) parts.push(sessionSection(focus, date, info));
  for (const it of info.items) {
    if (it.state === 'ride' && !info.activities.length) parts.push(ridePanel(it.p));
    else if (it.state === 'moved') parts.push(movedRow(it));
  }
  const others = candidates.filter(id => id !== focus?.id).map(find);
  if (others.length) {
    parts.push(`<p class="label pad-x">Also planned</p><ul class="rows">${others.map(p => `<li>
      <button class="row-btn" data-session="${p.id}">
        <span class="row-main">${escapeHtml(p.label)}${p.is_optional ? ' <span class="dim">· optional</span>' : ''}</span>
      </button></li>`).join('')}</ul>`);
  }
  if (!parts.length) parts.push(restDay(date));

  body.innerHTML = `
    <div class="day-head">
      <p class="label">${escapeHtml(fmtDay(date))}${date === today ? ' · Today' : ''}</p>
      ${date !== today ? `<button class="btn-link" data-date="${today}">Back to today</button>` : ''}
    </div>
    ${parts.join('')}`;

  if (focus) {
    const done = date === today && doneToday(focus.id);
    $('startBtn').textContent = date === today && info.items.some(it => it.p.id === focus.id) ? 'Start workout' : 'Start it today';
    show($('startBar'), !done);
  }
  showResumeBar();
}

// One planned session in detail: its exercises with targets, and the Start bar.
function sessionSection(s, date, info) {
  const today = todayStr();
  const list = plannedBySession.get(s.id) || [];
  const targets = new Map(list.map(pe => [pe.id, targetsFor(pe)]));
  const it = info.items.find(x => x.p.id === s.id);
  const done = date === today && doneToday(s.id);
  let status;
  if (s.skipped) status = done ? 'Done' : 'Skipped this week';
  else if (!s.day_of_week) status = 'Any day';
  else if (!it) status = `Planned ${dayName(s.day_of_week)}`;
  else status = {
    todo: date === today ? 'Today' : date < today ? 'Not done yet · still this week' : 'Upcoming · targets if done next',
    missed: 'Missed',
    skipped: 'Not done',
    done: 'Done',
    open: 'In progress',
    moved: 'Done another day',
  }[it.state];
  const meta = [status, weekNote(s), s.is_optional ? 'optional' : ''].filter(Boolean).join(' · ');
  return `
    <section class="session-head">
      <h2 class="session-title">${escapeHtml(s.label)}</h2>
      <p class="session-meta"><span>${escapeHtml(meta)}</span><span class="num">~${estimateMinutes(list, targets)} min</span></p>
      ${s.notes ? `<p class="dim">${escapeHtml(s.notes)}</p>` : ''}
    </section>
    ${done ? donePanel(done) : ''}
    <ol class="ex-list">${list.map(pe => exerciseRow(pe, targets.get(pe.id), list)).join('')}</ol>
    ${done ? '<button class="btn-quiet again-btn" data-start-again>Do it again</button>' : ''}`;
}

// "Done today" summary at the top of a session finished today; opens the logged workout.
function donePanel(w) {
  return `<button class="row-btn done-panel" data-past="${w.id}" data-from="workout">
      <span class="row-main"><span aria-hidden="true">✓ </span>Done today</span>
      <span class="row-sub">${workoutFacts(w)}</span>
    </button>`;
}

// "34 min · 18 sets · Shoulder 1 · Effort 6" (no scores if unfinished).
function workoutFacts(w) {
  const n = setCount(w);
  const facts = [durationText(w), `${n} set${n === 1 ? '' : 's'}`].filter(Boolean).join(' · ');
  return isFinished(w)
    ? `${facts} · Shoulder <span class="num">${w.shoulder_pain}</span> · Effort <span class="num">${w.session_rpe}</span>`
    : facts;
}

// A workout done on the shown day; opens it (an unfinished one can be resumed from there).
function performedPanel(w) {
  const fin = isFinished(w);
  const status = fin ? '<span aria-hidden="true">✓ </span>Done' : 'Not finished';
  return `<button class="row-btn done-panel${fin ? '' : ' unfinished'}" data-past="${w.id}" data-from="workout">
      <span class="row-main">${escapeHtml(sessionLabel(w))}</span>
      <span class="row-sub"><span class="${fin ? 'signal' : 'warn'}">${status}</span> · ${workoutFacts(w)}</span>
    </button>`;
}

// A session planned for this day but done (or started) another day that week.
function movedRow(it) {
  const s = it.elsewhere.find(isFinished) || it.elsewhere[it.elsewhere.length - 1];
  const day = dayName(isoDow(dayStart(s.performed_on)));
  return `<button class="row-btn" data-past="${s.id}" data-from="workout">
      <span class="row-main">${escapeHtml(it.p.label)}</span>
      <span class="row-sub">Planned this day · ${isFinished(s) ? 'done' : 'started'} ${escapeHtml(day)}</span>
    </button>`;
}

function ridePanel(p) {
  return `<section class="panel ride-panel">
      <p class="label">${BIKE_ICON} Ride${weekNote(p) ? ` · ${escapeHtml(weekNote(p))}` : ''}${p.is_optional ? ' · optional' : ''}</p>
      <h2 class="panel-title">${escapeHtml(p.label)}</h2>
      ${p.notes ? `<p>${escapeHtml(p.notes)}</p>` : ''}
      <p class="dim">Recorded on the watch, not logged here.</p>
    </section>`;
}

// A ride done (from Garmin / intervals.icu), with the ride planned that day if any.
function activityPanel(a, planned) {
  const stats = activityStats(a).map(([v, u]) =>
    `<span class="stat"><span class="num">${escapeHtml(String(v))}</span>${u ? ` <span class="unit">${escapeHtml(u)}</span>` : ''}</span>`).join('');
  const plan = planned.map(p => `Planned: ${p.label}${p.notes ? ` · ${p.notes}` : ''}`).join(' · ');
  return `<section class="panel ride-panel done">
      <p class="label">${BIKE_ICON} <span aria-hidden="true">✓</span> Ride done${a.indoor ? ' · indoor' : ''}</p>
      <h2 class="panel-title">${escapeHtml(a.name || (planned[0]?.label ?? 'Ride'))}</h2>
      <p class="ride-stats">${stats}</p>
      ${plan ? `<p class="dim">${escapeHtml(plan)}</p>` : ''}
    </section>`;
}

// Nothing planned or done on the day. Today also lists what's next.
function restDay(date) {
  const today = todayStr();
  if (!inBlock(date)) {
    return `<section class="panel"><h2 class="panel-title">Nothing planned</h2>
      <p class="dim">${escapeHtml(activeBlock.name)} runs ${escapeHtml(fmtDate(activeBlock.start_date))} – ${escapeHtml(fmtDate(blockEnd()))}.</p></section>`;
  }
  if (date !== today) {
    return `<section class="panel"><h2 class="panel-title">Rest day</h2>
      <p class="dim">Nothing planned this day.</p></section>`;
  }
  const upcoming = [];
  for (let n = 1; n <= 7; n++) {
    const d = addDays(today, n);
    for (const p of plannedOn(d)) upcoming.push({ p, d });
  }
  const floating = anyDayIn(weekOf(today));
  const row = (p, attrs, sub) => `<li><button class="row-btn" ${attrs}>
      <span class="row-main">${isRide(p) ? `${BIKE_ICON} ` : ''}${escapeHtml(p.label)}${p.is_optional ? ' <span class="dim">· optional</span>' : ''}</span>
      <span class="row-sub">${escapeHtml(sub)}</span></button></li>`;
  return `
    <section class="panel">
      <h2 class="panel-title">Rest day</h2>
      <p class="dim">Nothing planned today. Pick a day or session to see it, or to do it today.</p>
    </section>
    <p class="label pad-x">Next up</p>
    <ul class="rows">
      ${upcoming.map(x => row(x.p, `data-date="${x.d}" data-pick="${x.p.id}"`, fmtDay(x.d))).join('')}
      ${floating.map(p => row(p, `data-session="${p.id}"`, 'Any day')).join('')}
    </ul>`;
}

// A workout left open today: the Start bar becomes "Resume", whatever is shown.
function showResumeBar() {
  const open = openSessionToday();
  if (!open || live) return;
  const label = plannedSessions.find(p => p.id === open.planned_session_id)?.label || 'workout';
  $('startBtn').textContent = `Resume ${label}`;
  show($('startBar'));
}

// ---------- The week strip ----------

const BIKE_ICON = '<svg class="bike" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="5.5" cy="16.5" r="3.5"/><circle cx="18.5" cy="16.5" r="3.5"/><path d="M5.5 16.5 9.5 9h5.5l3.5 7.5M9.5 9l3 7.5L15 9M8 6h3"/></svg>';
const DAY_LETTERS = ['M', 'T', 'W', 'T', 'F', 'S', 'S'];

function renderStrip() {
  const today = todayStr();
  const monday = weekOf(selectedDate);
  const sunday = addDays(monday, 6);
  const n = activeBlock ? blockWeeks().indexOf(monday) + 1 : 0;
  const week = n ? `Week ${n} of ${activeBlock.weeks}` : monday === weekOf(today) ? 'This week' : 'Week';
  const days = Array.from({ length: 7 }, (_, i) => dayCell(addDays(monday, i), i, today)).join('');
  // "Any day" sessions, when the shown week is in the block.
  const floating = activeBlock && monday <= blockEnd() && sunday >= activeBlock.start_date
    ? anyDayIn(monday) : [];
  $('weekStrip').innerHTML = `
    <div class="week-nav">
      <button class="icon-btn" data-week="-1" aria-label="Previous week">
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 18l-6-6 6-6"/></svg>
      </button>
      <p class="week-nav-mid"><span class="label">${escapeHtml(week)}</span>
        <span class="num">${escapeHtml(fmtDate(monday))} – ${escapeHtml(fmtDate(sunday))}</span></p>
      <button class="icon-btn" data-week="1" aria-label="Next week">
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 18l6-6-6-6"/></svg>
      </button>
    </div>
    <div class="strip">${days}</div>
    ${floating.length ? `<div class="any-day"><span class="label">Any day</span>${floating.map(p => {
      const on = p.id === selectedSessionId;
      return `<button class="btn-small${on ? ' on' : ''}" aria-pressed="${on}" data-session="${p.id}">${escapeHtml(p.label)}</button>`;
    }).join('')}</div>` : ''}`;
}

// One day of the strip: weekday letter, date, and a mark for what the day holds
// (always with a spoken label; the marks are symbols, not colour alone).
function dayCell(date, i, today) {
  const info = activeBlock ? dayInfo(date)
    : { performed: weekSessions.filter(s => s.performed_on === date), items: [], activities: weekActivities.filter(a => a.performed_on === date) };
  const fin = info.performed.filter(isFinished);
  const strength = info.items.filter(it => it.state !== 'ride');
  const rides = info.items.filter(it => it.state === 'ride');
  let mark = '', cls = 'rest', said = [];
  for (const s of info.performed) said.push(`${sessionLabel(s)} ${isFinished(s) ? 'done' : 'not finished'}`);
  for (const it of strength) {
    if (it.state === 'done' || it.state === 'open') continue; // said above
    const what = it.state === 'moved' ? `done ${dayName(isoDow(dayStart(it.elsewhere[0].performed_on)))}`
      : it.state === 'todo' && date < today ? 'not done yet, still this week'
      : { todo: it.p.is_optional ? 'optional' : 'planned', missed: 'missed', skipped: 'not done' }[it.state];
    said.push(`${it.p.label} ${what}`);
  }
  for (const a of info.activities) said.push(`ride done: ${activityShort(a)}`);
  if (!info.activities.length) for (const it of rides) said.push(`ride planned: ${it.p.label}`);
  const rideDone = info.activities.length > 0;

  if (fin.length) { mark = '✓'; cls = 'done'; }
  else if (info.performed.length) { mark = '◐'; cls = 'open'; }
  else if (strength.some(it => it.state === 'todo' && !it.p.is_optional)) { mark = '●'; cls = 'todo'; }
  else if (strength.some(it => it.state === 'todo')) { mark = '○'; cls = 'todo'; }
  else if (strength.some(it => it.state === 'missed')) { mark = '!'; cls = 'missed'; }
  else if (rideDone) { mark = '✓'; cls = 'done'; }
  else if (!rides.length && (strength.length || inBlock(date))) { mark = '–'; cls = 'rest'; }
  if (!said.length) said.push(inBlock(date) ? 'rest day' : 'nothing planned');

  const on = date === selectedDate;
  const label = `${fmtDayLong(date)}${date === today ? ', today' : ''}: ${said.join(', ')}`;
  return `<button class="day${on ? ' on' : ''}${date === today ? ' today' : ''}" data-date="${date}" aria-pressed="${on}" aria-label="${escapeHtml(label).replace(/"/g, '&quot;')}">
      <span class="day-name">${DAY_LETTERS[i]}</span>
      <span class="day-num num">${dayStart(date).getDate()}</span>
      <span class="day-marks"><span class="mark ${cls}">${mark}</span>${rideDone || rides.length ? `<span class="ride-mark${rideDone ? ' done' : ''}">${BIKE_ICON}</span>` : ''}</span>
    </button>`;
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

// Day cells, week arrows, "Back to today", rows and chips that pick a session.
$('main').addEventListener('click', ev => {
  const w = ev.target.closest('[data-week]');
  if (w) { shiftWeek(Number(w.dataset.week)); return; }
  const d = ev.target.closest('[data-date]');
  if (d) { selectDate(d.dataset.date, d.dataset.pick || null); return; }
  const b = ev.target.closest('[data-session]');
  if (b) selectSession(b.dataset.session || null);
});

$('main').addEventListener('click', ev => {
  if (ev.target.closest('[data-start-again]') && shownSessionId) startLive(shownSessionId);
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
  } else if (shownSessionId) {
    startLive(shownSessionId);
  }
});
