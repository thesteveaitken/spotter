// overview.js: the plan overview ("Plan" in the menu): each week of the active block
// with its planned sessions marked done, in progress, to do or missed.
// Shifting happens by doing: a planned session counts as done if it was logged on any
// day of that ISO week, and shows the day it was actually done. Nothing extra is stored.

let overviewSessions = [];   // performed sessions within the active block's weeks, oldest first
let overviewActivities = []; // rides (from Garmin / intervals.icu) within those weeks, oldest first

function resetOverviewState() {
  overviewSessions = [];
  overviewActivities = [];
}

async function openPlanOverview() {
  showView('plan');
  const body = $('view-plan');
  body.innerHTML = '<p class="dim pad">Loading…</p>';
  try {
    await loadPlan();
    overviewSessions = [];
    overviewActivities = [];
    if (activeBlock) {
      const weeks = blockWeeks();
      const last = addDays(weeks[weeks.length - 1], 6);
      [overviewSessions, overviewActivities] = await Promise.all([
        must(sb.from('sessions')
          .select(SESSION_LIST_COLUMNS)
          .gte('performed_on', weeks[0])
          .lte('performed_on', last)
          .order('performed_on')
          .order('started_at')),
        activitiesBetween(weeks[0], last),
      ]);
    }
  } catch (e) {
    console.error(e);
    body.innerHTML = '<p class="form-error pad">Could not load the plan. Try again.</p>';
    return;
  }
  renderPlanOverview();
}

function renderPlanOverview() {
  const body = $('view-plan');
  if (!activeBlock || !plannedSessions.length) {
    body.innerHTML = `<section class="panel"><h2 class="panel-title">No active plan</h2>
      <p class="dim">Ask the coach for a block. Once it's loaded, its weeks show here.</p></section>`;
    return;
  }
  const weeks = blockWeeks();
  const last = addDays(weeks[weeks.length - 1], 6);
  body.innerHTML = `
    <section class="session-head">
      <p class="label">Plan · ${escapeHtml(blockWeekText())}</p>
      <h2 class="session-title">${escapeHtml(activeBlock.name)}</h2>
      <p class="session-meta"><span>${escapeHtml(fmtDate(activeBlock.start_date))} – ${escapeHtml(fmtDate(last))}</span></p>
      ${activeBlock.notes ? `<p class="dim">${escapeHtml(activeBlock.notes)}</p>` : ''}
    </section>
    ${weeks.map((m, i) => weekPanel(m, i + 1)).join('')}`;
  // Weeks run in order; bring this week into view (past weeks above, future below).
  const cur = body.querySelector('.week.current');
  if (cur && cur !== body.querySelector('.week')) cur.scrollIntoView({ block: 'start' });
}

// A week's planned sessions in weekday order (Mon … Sun), "any day" ones last.
const byWeekday = monday => weekPlan(monday).sort((a, b) =>
  (a.day_of_week ?? 8) - (b.day_of_week ?? 8) || a.sort_order - b.sort_order);

function weekPanel(monday, n) {
  const today = todayStr();
  const sunday = addDays(monday, 6);
  const current = monday === weekOf(today);
  const over = sunday < today;
  const inWeek = overviewSessions.filter(s => s.performed_on >= monday && s.performed_on <= sunday);
  const ridesInWeek = overviewActivities.filter(a => a.performed_on >= monday && a.performed_on <= sunday);
  const used = new Set();
  const rows = [];
  let planned = 0, done = 0;
  for (const p of byWeekday(monday)) {
    const date = p.day_of_week ? addDays(monday, p.day_of_week - 1) : null;
    if (date && date < activeBlock.start_date) continue; // before the block began
    const mine = inWeek.filter(s => s.planned_session_id === p.id);
    mine.forEach(s => used.add(s.id));
    // A skipped session counts only if it was done anyway.
    if (!p.is_optional && !isRide(p) && (!p.skipped || mine.some(isFinished))) {
      planned++;
      if (mine.some(isFinished)) done++;
    }
    // A planned ride is done by a ride that day (an "any day" one: any ride that week).
    const rides = isRide(p) ? ridesInWeek.filter(a => !used.has(a.id) && (!date || a.performed_on === date)).slice(0, date ? undefined : 1) : [];
    rides.forEach(a => used.add(a.id));
    rows.push({ day: p.day_of_week ?? 8, html: plannedRow(p, date, mine, { today, current, over, rides }) });
  }
  // Workouts that match no planned session of this block (ad hoc, or another block's),
  // after any planned session on the same weekday.
  for (const s of inWeek.filter(x => !used.has(x.id))) {
    rows.push({ day: isoDow(dayStart(s.performed_on)) + 0.5, html: extraRow(s) });
  }
  for (const a of ridesInWeek.filter(x => !used.has(x.id))) {
    rows.push({ day: isoDow(dayStart(a.performed_on)) + 0.5, html: extraRideRow(a) });
  }
  rows.sort((a, b) => a.day - b.day); // stable: planned order kept within a day

  const range = `${fmtDate(monday)} – ${fmtDate(sunday)}`;
  const tally = monday > today ? '' : `<span class="num">${done} of ${planned}</span> done`;
  return `<section class="week${current ? ' current' : ''}" aria-labelledby="week-${n}">
    <div class="week-head">
      <h3 class="label" id="week-${n}">Week ${n}${current ? ' · this week' : ''} <span class="week-range">${escapeHtml(range)}</span></h3>
      <span class="row-sub">${tally}</span>
    </div>
    <ul class="week-rows">${rows.map(r => r.html).join('')}</ul>
  </section>`;
}

// One planned session in one week. A row with a logged workout opens it; otherwise
// the row opens its day in the workout view (where it can be started today).
// Rides are recorded on the watch, so they're never marked done or missed here.
function plannedRow(p, date, mine, { today, current, over, rides = [] }) {
  const finished = mine.filter(isFinished);
  let status = '', cls = '', target = `data-open-session="${p.id}" data-open-date="${date || ''}"`;
  if (p.skipped && !mine.length) {
    status = 'Skipped this week';
    cls = 'dim';
  } else if (isRide(p)) {
    if (rides.length) {
      status = `<span aria-hidden="true">✓ </span>Done${date ? '' : ` ${dayName(isoDow(dayStart(rides[0].performed_on)))}`}`;
      cls = 'done';
      target = `data-open-session="" data-open-date="${rides[0].performed_on}"`;
    } else if (date === today) { status = 'Today'; cls = 'today'; }
  } else if (finished.length) {
    status = `<span aria-hidden="true">✓ </span>Done ${finished.map(s => dayName(isoDow(dayStart(s.performed_on)))).join(', ')}`;
    cls = 'done';
    target = `data-past="${finished[0].id}" data-from="plan"`;
  } else if (mine.length) {
    const s = mine[mine.length - 1];
    status = s.performed_on === today ? 'In progress' : 'Not finished';
    cls = 'warn';
    target = `data-past="${s.id}" data-from="plan"`;
  } else if (over) {
    status = p.is_optional ? 'Not done' : 'Missed';
    cls = 'dim';
  } else if (current) {
    status = date === today ? 'Today' : 'To do';
    cls = date === today ? 'today' : '';
  }
  const when = date ? fmtDate(date) : 'Any day';
  return `<li><button class="week-row" ${target}>
      <span class="week-day">${escapeHtml(dayName(p.day_of_week))}</span>
      <span class="week-what">
        <span class="row-main">${isRide(p) ? `${BIKE_ICON} ` : ''}${escapeHtml(p.label)}</span>
        <span class="row-sub">${escapeHtml(when)}${isRide(p) ? ' · ride, on the watch' : ''}${weekNote(p) ? ` · ${escapeHtml(weekNote(p))}` : ''}${p.is_optional ? ' · optional' : ''}</span>
      </span>
      <span class="week-status ${cls}">${status}</span>
    </button></li>`;
}

function extraRow(s) {
  const status = isFinished(s) ? '<span aria-hidden="true">✓ </span>Done'
    : s.performed_on === todayStr() ? 'In progress' : 'Not finished';
  return `<li><button class="week-row" data-past="${s.id}" data-from="plan">
      <span class="week-day">${escapeHtml(dayName(isoDow(dayStart(s.performed_on))))}</span>
      <span class="week-what">
        <span class="row-main">${escapeHtml(sessionLabel(s))}</span>
        <span class="row-sub">${escapeHtml(fmtDate(s.performed_on))} · not in this week's plan</span>
      </span>
      <span class="week-status ${isFinished(s) ? 'done' : 'warn'}">${status}</span>
    </button></li>`;
}

// A ride done that matches no planned ride: opens its day.
function extraRideRow(a) {
  return `<li><button class="week-row" data-open-session="" data-open-date="${a.performed_on}">
      <span class="week-day">${escapeHtml(dayName(isoDow(dayStart(a.performed_on))))}</span>
      <span class="week-what">
        <span class="row-main">${BIKE_ICON} ${escapeHtml(a.name || 'Ride')}</span>
        <span class="row-sub">${escapeHtml(fmtDate(a.performed_on))} · ${escapeHtml(activityShort(a))}</span>
      </span>
      <span class="week-status done"><span aria-hidden="true">✓ </span>Done</span>
    </button></li>`;
}

// A planned session's row with nothing logged: show its day (an "any day" one: today) in the workout view.
$('main').addEventListener('click', ev => {
  const b = ev.target.closest('[data-open-session]');
  if (!b) return;
  selectedDate = b.dataset.openDate || todayStr();
  selectedSessionId = b.dataset.openSession || null;
  showView('workout');
  loadWorkoutView();
});
