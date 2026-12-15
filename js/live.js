// live.js: the live workout (design v2: two phases, fixed zones). Walks the session
// one set at a time (supersets alternate A1, A2, then rest). Phases, each with one
// dominant readout:
//   between : rest timer while resting; the target when there's no rest to wait for
//   lifting : the target (reps); for a timed exercise, the clock toward its target
// Zones, top to bottom and the same in every phase: top bar, progress, exercise panel
// (with its weight/reps controls), readout, context line (previous set / last
// session), buttons (main action + square secondary).
// Each set is saved the moment it is done; a failed save is retried.
// Step 1 of 2: resuming after a reload, the overview list and Finish come next.

let live = null;          // the workout in progress (see startLive), or null
let liveTicker = null;    // interval that redraws the clocks
let wakeLock = null;      // screen wake lock while a workout runs

function resetLiveState() {
  stopLive();
}

// ---------- Building the set sequence ----------
// Consecutive planned exercises with the same superset_group form a group; a group
// is done round by round (A1 set 1, A2 set 1, rest, A1 set 2 ...).
function groupPlanned(list) {
  const groups = [];
  for (const pe of list) {
    const g = groups[groups.length - 1];
    if (pe.superset_group && g && g[0].superset_group === pe.superset_group) g.push(pe);
    else groups.push([pe]);
  }
  return groups;
}

function buildSlots(list) {
  const slots = [];
  for (const g of groupPlanned(list)) {
    const targets = new Map(g.map(pe => [pe.id, targetsFor(pe)]));
    const rounds = Math.max(...g.map(pe => pe.sets));
    for (let r = 0; r < rounds; r++) {
      for (const pe of g) {
        if (r >= pe.sets) continue;
        const t = targets.get(pe.id);
        slots.push({
          id: newId(), pe, group: g, round: r, setNo: r + 1,
          timed: pe.exercise.measure === 'time',
          weight: t.load, amount: t.amounts[r], notes: t.notes, last: t.last,
          status: 'pending', startedAt: null, completedAt: null,
        });
      }
    }
  }
  return slots;
}

// Rest after slot i: none inside a superset round; otherwise the rest of the group's
// last member (for a single exercise, its own rest_seconds).
function restAfter(i) {
  const s = live.slots[i], next = live.slots[i + 1];
  if (!next) return 0;
  if (s.group.length > 1 && next.group === s.group && next.round === s.round) return 0;
  return s.group[s.group.length - 1].rest_seconds || 0;
}

// ---------- Starting and leaving ----------
async function startLive(plannedSessionId) {
  const ps = plannedSessions.find(s => s.id === plannedSessionId);
  const list = plannedBySession.get(plannedSessionId) || [];
  if (!ps || !list.length) return;
  const sessionId = newId();
  const startedAt = new Date();
  await withBusy($('startBtn'), 'Starting…', async () => {
    try {
      await must(sb.from('sessions').insert({
        id: sessionId, user_id: user.id, planned_session_id: ps.id,
        performed_on: todayStr(), started_at: startedAt.toISOString(),
      }));
    } catch (e) {
      console.error(e);
      showToast('Could not start. Try again.');
      return;
    }
    live = {
      sessionId, label: ps.label, list, startedAt: startedAt.getTime(),
      slots: buildSlots(list), idx: 0, prevIdx: null, phase: 'between',
      setStartedAt: null, restStartedAt: null, restTarget: 0, editing: null, lastRetry: 0,
    };
    document.body.classList.add('live');
    show($('view-workout'), false);
    show($('view-live'));
    window.scrollTo(0, 0);
    renderLive();
    liveTicker = setInterval(tick, 250);
    keepAwake();
  });
}

function stopLive() {
  clearInterval(liveTicker);
  liveTicker = null;
  live = null;
  wakeLock?.release().catch(() => {});
  wakeLock = null;
  document.body.classList.remove('live');
}

function leaveLive() {
  const unsaved = live.slots.filter(s => s.status === 'failed' || s.status === 'saving').length;
  const msg = unsaved
    ? `${unsaved} set${unsaved > 1 ? 's are' : ' is'} not saved yet and will be lost. Leave anyway?`
    : 'Leave this workout? The sets you have done are saved.';
  if (live.phase !== 'done' && !confirm(msg)) return;
  stopLive();
  show($('view-live'), false);
  show($('view-workout'));
  loadWorkoutView(); // targets now reflect what was just logged
}

// ---------- Set actions ----------
function startSet() {
  live.setStartedAt = Date.now();
  live.phase = 'lifting';
  renderLive();
}

// Started by mistake: back to between sets, nothing saved. Rest timing carries on.
function cancelSet() {
  live.setStartedAt = null;
  live.phase = 'between';
  renderLive();
}

function doneSet() {
  const s = live.slots[live.idx];
  const now = Date.now();
  s.startedAt = live.phase === 'lifting' ? live.setStartedAt : null;
  s.completedAt = now;
  if (s.timed && s.startedAt) s.amount = Math.max(1, Math.round((now - s.startedAt) / 1000));
  saveSet(s);
  live.prevIdx = live.idx;
  live.idx++;
  live.setStartedAt = null;
  live.restStartedAt = now;
  if (live.idx >= live.slots.length) {
    live.phase = 'done';
  } else {
    live.phase = 'between';
    live.restTarget = restAfter(live.prevIdx);
  }
  renderLive();
}

async function saveSet(s) {
  s.status = 'saving';
  const row = {
    id: s.id, user_id: user.id, session_id: live.sessionId,
    exercise_id: s.pe.exercise_id, planned_exercise_id: s.pe.id, set_number: s.setNo,
    weight_lbs: s.weight, reps: s.timed ? null : s.amount, duration_seconds: s.timed ? s.amount : null,
    is_warmup: false,
    started_at: s.startedAt ? new Date(s.startedAt).toISOString() : null,
    completed_at: new Date(s.completedAt).toISOString(),
  };
  const session = live.sessionId;
  try {
    // Upsert by id, so a retry after a lost response never makes a duplicate.
    await must(sb.from('sets').upsert(row, { onConflict: 'id' }));
    if (live?.sessionId === session) s.status = 'saved';
  } catch (e) {
    console.error(e);
    if (live?.sessionId === session) s.status = 'failed';
  }
  if (live?.sessionId === session) renderSaveState();
}

function retryFailed() {
  if (!live) return;
  live.lastRetry = Date.now();
  for (const s of live.slots) if (s.status === 'failed') saveSet(s);
}
window.addEventListener('online', retryFailed);

// Steppers. Weight steps by the exercise's load_increment and applies to the later
// sets of that exercise too (a weight change usually holds); reps or time are per set.
function adjust(target, field, dir) {
  if (field === 'w') {
    const inc = Number(target.pe.exercise.load_increment) || 5;
    const max = target.pe.exercise.equipment === 'dumbbell' ? DUMBBELL_MAX : Infinity;
    const w = Math.min(max, Math.max(0, (target.weight || 0) + dir * inc));
    if (target === live.editing?.draft) { target.weight = w; return; }
    for (const s of live.slots) if (s.pe === target.pe && s.status === 'pending' && s.setNo >= target.setNo) s.weight = w;
    target.weight = w;
  } else {
    const step = target.timed ? TIME_STEP : 1;
    target.amount = Math.max(target.timed ? step : 0, (target.amount || 0) + dir * step);
  }
}

// ---------- Editing a set already done ----------
function openEdit(i) {
  const s = live.slots[i];
  live.editing = { i, draft: { pe: s.pe, timed: s.timed, weight: s.weight, amount: s.amount, setNo: s.setNo } };
  renderEdit();
}

function saveEdit() {
  const { i, draft } = live.editing;
  const s = live.slots[i];
  s.weight = draft.weight;
  s.amount = draft.amount;
  live.editing = null;
  saveSet(s);
  renderEdit();
  renderLive();
}

// ---------- Clocks ----------
const fmtClock = ms => {
  const t = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = t % 60;
  return h ? `${h}:${pad2(m)}:${pad2(s)}` : `${m}:${pad2(s)}`;
};

function tick() {
  if (!live) return;
  const now = Date.now();
  const set = (id, text) => { const el = $(id); if (el && el.textContent !== text) el.textContent = text; };
  const bar = (id, frac, over) => {
    const el = $(id);
    if (!el) return;
    el.style.width = `${Math.min(100, Math.max(0, frac * 100))}%`;
    el.classList.toggle('over', !!over);
  };
  set('liveClock', fmtClock(now - live.startedAt));
  if (live.phase === 'lifting') {
    const ms = now - live.setStartedAt;
    set('setClock', fmtClock(ms));
    const s = live.slots[live.idx];
    if (s.timed) bar('timedBar', ms / (s.amount * 1000));
  }
  if (live.phase === 'between' && live.restStartedAt) {
    const ms = now - live.restStartedAt;
    if (live.restTarget > 0) {
      const over = ms - live.restTarget * 1000;
      set('restClock', fmtClock(ms));
      bar('restBar', ms / (live.restTarget * 1000), over > 0);
      set('restOf', over > 0 ? `+${fmtClock(over)} over ${fmtSecs(live.restTarget)}` : `of ${fmtSecs(live.restTarget)} planned`);
      $('restOf')?.classList.toggle('over', over > 0);
    } else {
      set('sinceClock', `${fmtClock(ms)} since last set`);
    }
  }
  if (now - live.lastRetry > 10000 && live.slots.some(s => s.status === 'failed')) retryFailed();
}

// Keep the screen on during a workout (where the browser supports it). The lock is
// dropped when the page is hidden, so take it again when it comes back.
async function keepAwake() {
  try {
    if (live && 'wakeLock' in navigator && !document.hidden) wakeLock = await navigator.wakeLock.request('screen');
  } catch { /* not allowed or not supported: timers still work from timestamps */ }
}
document.addEventListener('visibilitychange', () => { if (live && !document.hidden) keepAwake(); });

// ---------- Rendering ----------
const unitFor = pe => (pe.exercise.equipment === 'dumbbell' ? 'lb each' : 'lb');
const amountText = s => (s.timed ? fmtSecs(s.amount) : String(s.amount));

function renderLive() {
  if (!live) return;
  const cur = live.slots[live.idx];
  const parts = live.phase === 'done' ? doneParts() : live.phase === 'lifting' ? liftingParts(cur) : betweenParts(cur);
  $('view-live').innerHTML = `
    ${liveHeaderHtml(cur)}
    <p id="saveState" class="save-state" role="status" hidden></p>
    ${parts.panel}
    <section class="panel readout${live.phase === 'lifting' ? ' active' : ''}" aria-live="off">${parts.readout}</section>
    ${parts.context}
    <div class="live-actions">${parts.actions}</div>`;
  renderSaveState();
  tick();
}

// Update the weight and reps/time figures in place after a stepper tap (no full redraw).
function refreshValues() {
  const s = live.slots[live.idx];
  if (!s) return;
  document.querySelectorAll('#view-live [data-bind="w"]').forEach(el => { el.textContent = fmtWeight(s.weight); });
  document.querySelectorAll('#view-live [data-bind="a"]').forEach(el => { el.textContent = amountText(s); });
}

function renderSaveState() {
  const el = $('saveState');
  if (!el || !live) return;
  const failed = live.slots.filter(s => s.status === 'failed').length;
  el.textContent = failed ? `${failed} set${failed > 1 ? 's' : ''} not saved yet · retrying` : '';
  show(el, failed > 0);
}

function liveHeaderHtml(cur) {
  const pes = live.list;
  const segs = pes.map(pe => {
    const done = live.slots.filter(s => s.pe === pe && s.status !== 'pending').length;
    return `<span class="seg" style="--fill:${Math.round((done / pe.sets) * 100)}%"></span>`;
  }).join('');
  const n = cur ? pes.indexOf(cur.pe) + 1 : pes.length;
  return `<div class="live-head">
      <div><p class="label">${escapeHtml(live.label)}</p><p class="num live-clock" id="liveClock">0:00</p></div>
      <button class="icon-btn" data-act="leave" aria-label="Leave workout">
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01"/></svg>
      </button>
    </div>
    <div class="progress-wrap">
      <div class="progress" style="grid-template-columns: repeat(${pes.length}, minmax(0, 1fr))">${segs}</div>
      <p class="progress-label">Exercise ${n} of ${pes.length}</p>
    </div>`;
}

const tagFor = s => (s.group.length > 1 ? `${s.pe.superset_group}${s.group.indexOf(s.pe) + 1}` : '');

function cuesFor(s) {
  return [
    ...s.notes,
    s.pe.target_rir != null ? `Stop with ${s.pe.target_rir} in the tank` : '',
    s.pe.exercise.shoulder_note || '',
    s.pe.notes || '',
  ].filter(Boolean);
}

// Zone 3: what you're doing (or doing next), with its controls.
function exercisePanel(s, lead) {
  const tag = tagFor(s);
  const head = [lead, tag, `Set ${s.setNo} of ${s.pe.sets}`].filter(Boolean).join(' · ');
  const cues = cuesFor(s);
  const flag = s.notes.length > 0;
  return `<section class="panel ex-panel">
      <p class="label signal">${escapeHtml(head)}</p>
      <h2 class="live-name">${escapeHtml(s.pe.exercise.name)}${s.pe.exercise.per_side ? ' <span class="per">per side</span>' : ''}</h2>
      ${cues.length ? `<p class="ex-cues${flag ? ' flag' : ''}">${cues.map(escapeHtml).join(' · ')}</p>` : ''}
      ${controlsHtml(s, 'cur')}
    </section>`;
}

function controlsHtml(s, ref) {
  const cells = [];
  if (s.weight != null) cells.push(stepRow(ref, 'w', fmtWeight(s.weight), unitFor(s.pe), 'weight'));
  cells.push(stepRow(ref, 'a', amountText(s), s.timed ? 'target' : 'reps', s.timed ? 'time' : 'reps'));
  return `<div class="controls" style="grid-template-columns: repeat(${cells.length}, minmax(0, 1fr))">${cells.join('')}</div>`;
}

function stepRow(ref, field, value, unit, what) {
  return `<div class="step-row">
      <button class="step" data-act="adj" data-ref="${ref}" data-field="${field}" data-dir="-1" aria-label="Less ${what}">−</button>
      <div class="step-mid"><span class="num"${ref === 'cur' ? ` data-bind="${field}"` : ''}>${value}</span><span class="label">${unit}</span></div>
      <button class="step" data-act="adj" data-ref="${ref}" data-field="${field}" data-dir="1" aria-label="More ${what}">+</button>
    </div>`;
}

// Zone 5: the set just done (between sets) or last session's numbers (lifting).
function previousSetHtml() {
  if (live.prevIdx == null) return lastSessionHtml(live.slots[live.idx]);
  const p = live.slots[live.prevIdx];
  const time = p.startedAt ? ` · ${fmtClock(p.completedAt - p.startedAt)}` : '';
  const what = `${p.weight != null ? `${fmtWeight(p.weight)} × ` : ''}${amountText(p)}`;
  const name = p.pe.exercise.name;
  return `<div class="context">
      <div class="grow-x"><p class="label">Previous set</p>
        <p class="context-line"><span class="num text">${escapeHtml(what)}</span>${time} · ${escapeHtml(name)} set ${p.setNo}</p></div>
      <button class="icon-btn" data-act="edit" data-i="${live.prevIdx}" aria-label="Edit previous set">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 20h4L19 9l-4-4L4 16v4z"/></svg>
      </button>
    </div>`;
}

function lastSessionHtml(s) {
  const last = s ? fmtLastSets(s.last, s.timed) : '';
  return `<div class="context">
      <div class="grow-x"><p class="label">Last session</p>
        <p class="context-line">${last ? `<span class="num text">${escapeHtml(last)}</span>` : 'First time'}</p></div>
    </div>`;
}

const squareBtn = (act, label, path) => `<button class="square-btn" data-act="${act}" aria-label="${label}">
    <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${path}"/></svg></button>`;
const CHECK = 'M5 12l5 5 9-10';
const CROSS = 'M6 6l12 12M18 6L6 18';

function betweenParts(s) {
  const resting = live.restTarget > 0 && live.prevIdx != null;
  const sub = s.timed ? 'target time'
    : `reps${s.weight != null ? ` · <span class="num text" data-bind="w">${fmtWeight(s.weight)}</span> ${unitFor(s.pe)}` : ''}`;
  const readout = resting
    ? `<p class="label">Rest</p>
       <p class="num big-clock signal" id="restClock">0:00</p>
       <div class="bar"><span id="restBar"></span></div>
       <p class="num dim small" id="restOf"></p>`
    : `<p class="label">Go when ready</p>
       <p class="num big-num" data-bind="a">${amountText(s)}</p>
       <p class="dim">${sub}</p>
       ${live.prevIdx != null ? '<p class="num dim small" id="sinceClock"></p>' : ''}`;
  const lead = live.prevIdx == null ? 'First' : resting ? 'Up next' : 'Up next · no rest';
  return {
    panel: exercisePanel(s, lead),
    readout,
    context: previousSetHtml(),
    actions: `<button class="btn-primary" data-act="start">Start set</button>${squareBtn('done', 'Log set without timing', CHECK)}`,
  };
}

function liftingParts(s) {
  const readout = s.timed
    ? `<p class="label">Time</p>
       <p class="num big-clock signal" id="setClock">0:00</p>
       <div class="bar"><span id="timedBar"></span></div>
       <p class="num dim small">of <span data-bind="a">${fmtSecs(s.amount)}</span></p>`
    : `<p class="label">Target</p>
       <p class="num big-num signal" data-bind="a">${s.amount}</p>
       <p class="dim">reps${s.weight != null ? ` · <span class="num text" data-bind="w">${fmtWeight(s.weight)}</span> ${unitFor(s.pe)}` : ''}</p>
       <p class="dim small">Set time <span class="num text" id="setClock">0:00</span></p>`;
  return {
    panel: exercisePanel(s, 'Lifting'),
    readout,
    context: lastSessionHtml(s),
    actions: `<button class="btn-primary" data-act="done">Done</button>${squareBtn('cancel', 'Cancel this set', CROSS)}`,
  };
}

function doneParts() {
  return {
    panel: `<section class="panel ex-panel"><p class="label signal">Workout</p><h2 class="live-name">All sets done</h2>
      <p class="ex-cues">The Finish screen (shoulder pain, effort, notes) comes in the next step.</p></section>`,
    readout: `<p class="label">Workout time</p><p class="num big-clock">${fmtClock(Date.now() - live.startedAt)}</p>`,
    context: previousSetHtml(),
    actions: '<button class="btn-primary" data-act="leave">Back to plan</button>',
  };
}

function renderEdit() {
  const ov = $('editSheet');
  if (!live?.editing) { ov.classList.remove('open'); ov.innerHTML = ''; return; }
  const d = live.editing.draft;
  ov.innerHTML = `<div class="sheet" role="dialog" aria-modal="true" aria-labelledby="editTitle">
      <h2 id="editTitle" class="live-name">Edit ${escapeHtml(d.pe.exercise.name)} · set ${d.setNo}</h2>
      ${controlsHtml(d, 'edit')}
      <div class="sheet-actions">
        <button class="btn-quiet" data-act="edit-cancel">Cancel</button>
        <button class="btn-primary" data-act="edit-save">Save</button>
      </div>
    </div>`;
  const opening = !ov.classList.contains('open');
  ov.classList.add('open');
  if (opening) ov.querySelector('[data-act="edit-save"]').focus();
}

// ---------- Events (one delegated handler) ----------
function onLiveClick(ev) {
  if (!live) return;
  if (ev.target === $('editSheet')) { live.editing = null; renderEdit(); return; } // tap outside the sheet
  const b = ev.target.closest('[data-act]');
  if (!b) return;
  const act = b.dataset.act;
  if (act === 'start') startSet();
  else if (act === 'done') doneSet();
  else if (act === 'cancel') cancelSet();
  else if (act === 'leave') leaveLive();
  else if (act === 'edit') openEdit(Number(b.dataset.i));
  else if (act === 'edit-save') saveEdit();
  else if (act === 'edit-cancel') { live.editing = null; renderEdit(); }
  else if (act === 'adj') {
    if (b.dataset.ref === 'edit') {
      adjust(live.editing.draft, b.dataset.field, Number(b.dataset.dir));
      renderEdit();
    } else {
      adjust(live.slots[live.idx], b.dataset.field, Number(b.dataset.dir));
      refreshValues();
    }
  }
}
$('view-live').addEventListener('click', onLiveClick);
$('editSheet').addEventListener('click', onLiveClick);
document.addEventListener('keydown', ev => {
  if (ev.key === 'Escape' && live?.editing) { live.editing = null; renderEdit(); }
});
