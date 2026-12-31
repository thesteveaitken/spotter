// live.js: the live workout (design v2: two phases, fixed zones). Walks the session
// one set at a time (supersets alternate A1, A2, then rest). Phases, each with one
// dominant readout:
//   between : rest timer while resting; the target when there's no rest to wait for
//   lifting : the target (reps); for a timed exercise, the clock toward its target
// Zones, top to bottom and the same in every phase: top bar, progress, exercise panel
// (with its weight/reps controls), readout, context line (previous set / last
// session), buttons (main action + square secondary).
// Each set is saved the moment it is done; a failed save is retried. A workout left
// open (no Finish yet) is resumed from its saved sets. The list sheet jumps to or
// skips exercises and edits done sets; Finish records shoulder pain, effort, notes.

let live = null;          // the workout in progress (see startLive), or null
let liveTicker = null;    // interval that redraws the clocks
let wakeLock = null;      // screen wake lock while a workout runs

function resetLiveState() {
  stopLive();
}

// ---------- Building the set sequence ----------
// Consecutive planned exercises with the same superset_group form a group; a group
// is done round by round (A1 set 1, A2 set 1, rest, A1 set 2 ...). The coach's
// warm-up sets (planned_exercises.warmups) come first: each member's, in order, each
// followed by its own rest. Warm-up slots have warmup: true and are numbered 1, 2 ...
// on their own (set_number in the database, with is_warmup = true).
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
    for (const pe of g) {
      const t = targets.get(pe.id);
      warmupSets(pe, t).forEach((w, k, all) => slots.push({
        id: newId(), pe, group: g, round: -1, setNo: k + 1, warmup: true, wuCount: all.length, rest: w.rest,
        timed: pe.exercise.measure === 'time',
        weight: w.weight, amount: w.amount, target: w.amount, notes: t.notes, last: t.last,
        status: 'pending', startedAt: null, completedAt: null,
      }));
    }
    const rounds = Math.max(...g.map(pe => pe.sets));
    for (let r = 0; r < rounds; r++) {
      for (const pe of g) {
        if (r >= pe.sets) continue;
        const t = targets.get(pe.id);
        slots.push({
          id: newId(), pe, group: g, round: r, setNo: r + 1, warmup: false,
          timed: pe.exercise.measure === 'time',
          weight: t.load, amount: t.amounts[r], target: t.amounts[r], notes: t.notes, last: t.last,
          status: 'pending', startedAt: null, completedAt: null,
        });
      }
    }
  }
  return slots;
}

// Rest after slot i: a warm-up's own rest; none inside a superset round; otherwise
// the rest of the group's last member (for a single exercise, its own rest_seconds).
function restAfter(i) {
  const s = live.slots[i], next = live.slots[i + 1];
  if (!next) return 0;
  if (s.warmup) return s.rest;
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
  selectedSessionId = ps.id; // afterwards, the workout view shows this session, today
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
    enterLive({
      sessionId, label: ps.label, list, startedAt: startedAt.getTime(),
      slots: buildSlots(list), idx: 0, prevIdx: null, phase: 'between',
      setStartedAt: null, restStartedAt: null, restTarget: 0,
    });
  });
}

function enterLive(state) {
  live = { editing: null, lastRetry: 0, finish: { pain: null, rpe: null, notes: '' }, ...state };
  selectedDate = todayStr(); // leaving the workout returns to today
  document.body.classList.add('live');
  show($('view-workout'), false);
  show($('view-live'));
  window.scrollTo(0, 0);
  renderLive();
  clearInterval(liveTicker);
  liveTicker = setInterval(tick, 250);
  keepAwake();
}

// Reopen an unfinished workout from its saved sets (after a reload, or "Resume").
// Returns false if its planned session isn't in the active plan.
async function resumeLive(session) {
  const ps = plannedSessions.find(p => p.id === session.planned_session_id);
  const list = plannedBySession.get(session.planned_session_id) || [];
  if (!ps || !list.length) return false;
  selectedSessionId = ps.id;
  const rows = (await must(sb.from('sets')
    .select('id, session_id, planned_exercise_id, set_number, weight_lbs, reps, duration_seconds, is_warmup, started_at, completed_at')
    .eq('session_id', session.id))).filter(r => r.session_id === session.id);
  const slots = buildSlots(list);
  for (const r of rows) {
    const s = slots.find(x => x.pe.id === r.planned_exercise_id && x.setNo === r.set_number && x.warmup === r.is_warmup && x.status === 'pending');
    if (!s) continue;
    Object.assign(s, {
      id: r.id, status: 'saved',
      weight: r.weight_lbs == null ? null : Number(r.weight_lbs),
      amount: s.timed ? r.duration_seconds : r.reps,
      startedAt: r.started_at ? Date.parse(r.started_at) : null,
      completedAt: Date.parse(r.completed_at),
    });
  }
  // A weight changed mid-exercise carries on to that exercise's remaining working sets.
  for (const pe of list) {
    const done = slots.filter(x => x.pe === pe && !x.warmup && x.status === 'saved');
    const lastW = done.length ? done[done.length - 1].weight : undefined;
    if (lastW !== undefined) for (const x of slots) if (x.pe === pe && !x.warmup && x.status === 'pending') x.weight = lastW;
  }
  let prevIdx = null;
  slots.forEach((x, i) => { if (x.status === 'saved' && (prevIdx == null || x.completedAt > slots[prevIdx].completedAt)) prevIdx = i; });
  const state = {
    sessionId: session.id, label: ps.label, list, slots, startedAt: Date.parse(session.started_at),
    prevIdx, idx: -1, phase: 'between', setStartedAt: null,
    restStartedAt: prevIdx != null ? slots[prevIdx].completedAt : null, restTarget: 0,
  };
  live = state; // nextPending / restAfter read `live`
  state.idx = nextPending(prevIdx ?? -1);
  if (state.idx < 0) state.phase = 'finish';
  else if (prevIdx != null) state.restTarget = restBetween(prevIdx, state.idx);
  enterLive(state);
  return true;
}

function stopLive() {
  clearInterval(liveTicker);
  liveTicker = null;
  live = null;
  stopSound();
  wakeLock?.release().catch(() => {});
  wakeLock = null;
  document.body.classList.remove('live');
}

// Back to the plan screen. The workout stays open (no Finish yet), so the plan
// screen offers "Resume"; it is not reopened automatically this visit.
function backToPlan() {
  const unsaved = live.slots.filter(s => s.status === 'failed' || s.status === 'saving').length;
  if (unsaved && !confirm(`${unsaved} set${unsaved > 1 ? 's are' : ' is'} not saved yet and will be lost. Leave anyway?`)) return;
  resumeDismissed = live.sessionId;
  closeList();
  stopLive();
  show($('view-live'), false);
  show($('view-workout'));
  loadWorkoutView();
}

// Delete the workout and its sets (e.g. a test, or started by mistake).
async function discardLive() {
  const n = live.slots.filter(isDone).length;
  if (!confirm(`Discard this workout?${n ? ` Its ${n} logged set${n > 1 ? 's' : ''} will be deleted.` : ''}`)) return;
  try {
    await must(sb.from('sessions').delete().eq('id', live.sessionId)); // sets go with it (on delete cascade)
  } catch (e) {
    console.error(e);
    showToast('Could not discard. Try again.');
    return;
  }
  closeList();
  stopLive();
  show($('view-live'), false);
  show($('view-workout'));
  showToast('Workout discarded.');
  loadWorkoutView();
}

// ---------- Set actions ----------
const isDone = s => s.status === 'saved' || s.status === 'saving' || s.status === 'failed';

// The next set still to do after slot `from`, wrapping round (skipped sets are not
// pending); -1 when none is left.
function nextPending(from) {
  const n = live.slots.length;
  for (let k = 1; k <= n; k++) {
    const i = (((from + k) % n) + n) % n;
    if (live.slots[i].status === 'pending') return i;
  }
  return -1;
}

// Rest between the set just done and the next one: the planned rest when it follows
// in order; after a jump, the rest of the warm-up or exercise just done.
function restBetween(prevIdx, nextIdx) {
  if (nextIdx === prevIdx + 1) return restAfter(prevIdx);
  if (live.slots[prevIdx].warmup) return live.slots[prevIdx].rest;
  const g = live.slots[prevIdx].group;
  return g[g.length - 1].rest_seconds || 0;
}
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
  live.idx = nextPending(live.idx);
  live.setStartedAt = null;
  live.restStartedAt = now;
  if (live.idx < 0) {
    live.phase = 'finish';
  } else {
    live.phase = 'between';
    live.restTarget = restBetween(live.prevIdx, live.idx);
  }
  renderLive();
}

async function saveSet(s) {
  s.status = 'saving';
  const row = {
    id: s.id, user_id: user.id, session_id: live.sessionId,
    exercise_id: s.pe.exercise_id, planned_exercise_id: s.pe.id, set_number: s.setNo,
    weight_lbs: s.weight, reps: s.timed ? null : s.amount, duration_seconds: s.timed ? s.amount : null,
    is_warmup: s.warmup,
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

// Steppers. Weight steps to the next owned dumbbell, or by 5 lb for a barbell,
// load_increment for other equipment (stepWeight() in progression.js), and applies to the later working sets of that
// exercise too (a weight change usually holds); a warm-up's weight, and reps or time, are per
// set. A typed weight is kept as typed: it records what was actually lifted.
function adjust(target, field, dir) {
  if (field === 'w') setValue(target, 'w', stepWeight(target.pe.exercise, target.weight || 0, dir));
  else setValue(target, 'a', (target.amount || 0) + dir * (target.timed ? TIME_STEP : 1));
}

// Set a weight or amount (from a stepper or typed), within limits.
function setValue(target, field, v) {
  if (field === 'w') {
    const max = target.pe.exercise.equipment === 'dumbbell' ? DUMBBELL_MAX : Infinity;
    const w = Math.min(max, Math.max(0, Math.round(v * 100) / 100));
    if (target === live.editing?.draft || target.warmup) { target.weight = w; return; }
    for (const s of live.slots) if (s.pe === target.pe && !s.warmup && s.status === 'pending' && s.setNo >= target.setNo) s.weight = w;
    target.weight = w;
  } else {
    target.amount = Math.max(target.timed ? 1 : 0, Math.round(v));
  }
}

// Typed values. Weight: a number (decimals allowed). Reps: a whole number. Time, on a
// keypad with no colon, like a microwave: the last two digits are seconds ("600" = 6:00,
// "45" = 0:45, "219" = 2:19); "2:19" also works. Returns null if it isn't a number.
function parseTyped(text, field, timed) {
  const t = text.trim();
  if (!t) return null;
  if (field === 'w') { const n = Number(t.replace(',', '.')); return Number.isFinite(n) ? n : null; }
  if (!timed) return /^\d+$/.test(t) ? Number(t) : null;
  const m = t.match(/^(\d+):(\d{1,2})$/);
  if (m) return Number(m[1]) * 60 + Number(m[2]);
  if (!/^\d+$/.test(t)) return null;
  return t.length <= 2 ? Number(t) : Math.floor(Number(t) / 100) * 60 + (Number(t) % 100);
}

// Swap a stepper's number for a keypad input; Enter or leaving the field applies it,
// Escape (or an empty / invalid entry) keeps the old value.
function startTyping(b) {
  const { ref, field } = b.dataset;
  const target = ref === 'edit' ? live.editing.draft : live.slots[live.idx];
  const input = document.createElement('input');
  input.className = 'step-input';
  input.type = 'text';
  input.inputMode = field === 'w' ? 'decimal' : 'numeric';
  input.enterKeyHint = 'done';
  input.autocomplete = 'off';
  input.placeholder = b.querySelector('.num').textContent;
  input.setAttribute('aria-label', b.getAttribute('aria-label'));
  let done = false;
  const finish = apply => {
    if (done) return;
    done = true;
    const v = apply ? parseTyped(input.value, field, target.timed) : null;
    if (v != null) setValue(target, field, v);
    // Put the number back in place rather than redrawing: this often runs on blur,
    // when the tap that caused it (Save, Done ...) still has to land on its button.
    b.querySelector('.num').textContent = field === 'w' ? fmtWeight(target.weight) : amountText(target);
    input.replaceWith(b);
    if (ref !== 'edit') refreshValues();
  };
  input.addEventListener('keydown', ev => {
    if (ev.key === 'Enter') { ev.preventDefault(); finish(true); }
    else if (ev.key === 'Escape') { ev.stopPropagation(); finish(false); }
  });
  input.addEventListener('blur', () => finish(true));
  b.replaceWith(input);
  input.focus();
}

// ---------- Editing a set already done ----------
function openEdit(i) {
  const s = live.slots[i];
  live.editing = { i, draft: { pe: s.pe, timed: s.timed, weight: s.weight, amount: s.amount, target: s.target, setNo: s.setNo, warmup: s.warmup } };
  renderEdit();
}

// Remove a logged set: it is deleted and becomes a set to do again.
async function removeSet() {
  const { i } = live.editing;
  const s = live.slots[i];
  if (s.status === 'saving') { showToast('Still saving that set. Try again in a moment.'); return; }
  if (!confirm(`Remove ${s.pe.exercise.name} ${setShort(s)}?`)) return;
  try {
    if (s.status !== 'failed') await must(sb.from('sets').delete().eq('id', s.id));
  } catch (e) {
    console.error(e);
    showToast('Could not remove. Try again.');
    return;
  }
  Object.assign(s, { status: 'pending', id: newId(), startedAt: null, completedAt: null });
  live.editing = null;
  live.prevIdx = null;
  live.slots.forEach((x, j) => { if (isDone(x) && (live.prevIdx == null || x.completedAt > live.slots[live.prevIdx].completedAt)) live.prevIdx = j; });
  if (live.phase === 'finish' || live.idx < 0) { live.idx = i; live.phase = 'between'; live.restTarget = 0; }
  else if (live.phase === 'between' && live.slots[live.idx].pe === s.pe && i < live.idx) live.idx = i; // redo it next
  renderEdit();
  if ($('listSheet').classList.contains('open')) renderList();
  renderLive();
  showToast('Set removed.');
}

function saveEdit() {
  const { i, draft } = live.editing;
  const s = live.slots[i];
  s.weight = draft.weight;
  s.amount = draft.amount;
  live.editing = null;
  saveSet(s);
  renderEdit();
  if ($('listSheet').classList.contains('open')) renderList();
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
  const resting = live.phase === 'between' && live.restStartedAt && live.restTarget > 0;
  restSound(resting ? (now - live.restStartedAt) / 1000 - live.restTarget : null);
  if (live.phase === 'between' && live.restStartedAt) {
    const ms = now - live.restStartedAt;
    if (live.restTarget > 0) {
      const over = ms - live.restTarget * 1000;
      set('restLabel', over >= 0 ? 'Go when ready' : 'Rest');
      $('restLabel')?.parentElement.classList.toggle('over', over >= 0);
      set('restClock', fmtClock(ms));
      bar('restBar', ms / (live.restTarget * 1000), over >= 0);
      set('restOf', over >= 0 ? `+${fmtClock(over)} over ${fmtSecs(live.restTarget)}` : `of ${fmtSecs(live.restTarget)} planned`);
      $('restOf')?.classList.toggle('over', over >= 0);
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
const amountText = s => (s.timed ? fmtSecs(s.amount) : String(s.amount));

function renderLive() {
  if (!live) return;
  if (live.phase === 'finish') { renderFinish(); return; }
  const cur = live.slots[live.idx];
  const parts = live.phase === 'lifting' ? liftingParts(cur) : betweenParts(cur);
  $('view-live').innerHTML = `
    ${liveHeaderHtml(cur)}
    <p id="saveState" class="save-state" role="status" hidden></p>
    ${parts.panel}
    <section class="panel readout${live.phase === 'lifting' ? ' active' : parts.resting ? ' resting' : ''}" aria-live="off">${parts.readout}</section>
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
    const done = live.slots.filter(s => s.pe === pe && !s.warmup && isDone(s)).length;
    return `<span class="seg" style="--fill:${Math.round((done / pe.sets) * 100)}%"></span>`;
  }).join('');
  const n = cur ? pes.indexOf(cur.pe) + 1 : pes.length;
  return `<div class="live-head">
      <div><p class="label">${escapeHtml(live.label)}</p><p class="num live-clock" id="liveClock">0:00</p></div>
      <button class="icon-btn" data-act="overview" aria-label="Workout list">
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01"/></svg>
      </button>
    </div>
    <div class="progress-wrap">
      <div class="progress" style="grid-template-columns: repeat(${pes.length}, minmax(0, 1fr))">${segs}</div>
      <p class="progress-label">Exercise ${n} of ${pes.length}</p>
    </div>`;
}

// "Set 2 of 3" or "Warm-up 1 of 2"; "set 2" or "warm-up 1".
const setName = s => (!s.warmup ? `Set ${s.setNo} of ${s.pe.sets}` : s.wuCount > 1 ? `Warm-up ${s.setNo} of ${s.wuCount}` : 'Warm-up');
const setShort = s => (s.warmup ? `warm-up ${s.setNo}` : `set ${s.setNo}`);

const tagFor = s => (s.group.length > 1 ? `${s.pe.superset_group}${s.group.indexOf(s.pe) + 1}` : '');

function cuesFor(s) {
  return [
    ...s.notes,
    s.pe.target_rir != null && !s.warmup ? `Stop with ${s.pe.target_rir} in the tank` : '',
    s.pe.exercise.shoulder_note || '',
    s.pe.notes || '',
  ].filter(Boolean);
}

// Zone 3: what you're doing (or doing next), with its controls.
function exercisePanel(s, lead) {
  const tag = tagFor(s);
  const head = [lead, tag, setName(s)].filter(Boolean).join(' · ');
  const cues = cuesFor(s);
  const flag = s.notes.length > 0;
  const wuLeft = live.slots.filter(x => x.pe === s.pe && x.warmup && x.status === 'pending').length;
  const skip = s.warmup && live.phase === 'between'
    ? `<button class="btn-small" data-act="skip-warmup">Skip warm-up${wuLeft > 1 ? 's' : ''}</button>` : '';
  return `<section class="panel ex-panel">
      <div class="ex-panel-top"><p class="label signal">${escapeHtml(head)}</p>${skip}</div>
      <h2 class="live-name">${infoButton(s.pe)}</h2>
      ${cues.length ? `<p class="ex-cues${flag ? ' flag' : ''}">${cues.map(escapeHtml).join(' · ')}</p>` : ''}
      ${controlsHtml(s, 'cur')}
    </section>`;
}

function controlsHtml(s, ref) {
  const cells = [];
  if (s.weight != null) cells.push(stepRow(ref, 'w', fmtWeight(s.weight), weightUnit(s.pe.exercise), 'weight'));
  // A set being edited is already done: its time is what was recorded, not a target.
  cells.push(stepRow(ref, 'a', amountText(s), s.timed ? `${ref === 'edit' ? 'time' : 'target'}${sideText(s.pe.exercise)}` : repsUnit(s.pe.exercise), s.timed ? 'time' : 'reps'));
  return `<div class="controls" style="grid-template-columns: repeat(${cells.length}, minmax(0, 1fr))">${cells.join('')}</div>`;
}

function stepRow(ref, field, value, unit, what) {
  return `<div class="step-row">
      <button class="step" data-act="adj" data-ref="${ref}" data-field="${field}" data-dir="-1" aria-label="Less ${what}">−</button>
      <div class="step-mid"><button class="step-val" data-act="type" data-ref="${ref}" data-field="${field}" aria-label="Type ${what}"><span class="num"${ref === 'cur' ? ` data-bind="${field}"` : ''}>${value}</span></button><span class="label">${unit}</span></div>
      <button class="step" data-act="adj" data-ref="${ref}" data-field="${field}" data-dir="1" aria-label="More ${what}">+</button>
    </div>`;
}

// Zone 5, between sets: the set just done (any exercise), editable; else last session.
function previousSetHtml() {
  if (live.prevIdx == null) return lastSessionHtml(live.slots[live.idx]);
  return doneSetHtml(live.prevIdx);
}

// Zone 5, lifting: this exercise's latest set today (a warm-up looks at warm-ups, a
// working set at working sets); on its first set, last session's numbers.
function liftingContextHtml(s) {
  let best = -1;
  live.slots.forEach((x, j) => {
    if (x.pe === s.pe && x.warmup === s.warmup && isDone(x) && (best < 0 || x.completedAt > live.slots[best].completedAt)) best = j;
  });
  return best < 0 ? lastSessionHtml(s) : doneSetHtml(best);
}

function doneSetHtml(i) {
  const p = live.slots[i];
  const time = p.startedAt ? ` · ${fmtClock(p.completedAt - p.startedAt)}` : '';
  const what = `${p.weight != null ? `${fmtWeight(p.weight)} × ` : ''}${amountText(p)}`;
  const name = p.pe.exercise.name;
  return `<div class="context">
      <div class="grow-x"><p class="label">Previous · ${setShort(p)}</p>
        <p class="context-line"><span class="num text">${escapeHtml(what)}</span>${time}</p>
        <p class="context-line">${escapeHtml(name)}</p></div>
      <button class="icon-btn" data-act="edit" data-i="${i}" aria-label="Edit previous set">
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
  const sub = s.timed ? `target time${sideText(s.pe.exercise)}`
    : `${repsUnit(s.pe.exercise)}${s.weight != null ? ` · <span class="num text" data-bind="w">${fmtWeight(s.weight)}</span> ${weightUnit(s.pe.exercise)}` : ''}`;
  const readout = resting
    ? `<p class="label" id="restLabel">Rest</p>
       <p class="num big-clock signal" id="restClock">0:00</p>
       <div class="bar"><span id="restBar"></span></div>
       <p class="num dim small" id="restOf"></p>`
    : `<p class="label">Go when ready</p>
       <p class="num big-num" data-bind="a">${amountText(s)}</p>
       <p class="dim">${sub}</p>
       ${live.prevIdx != null ? '<p class="num dim small" id="sinceClock"></p>' : ''}`;
  const lead = live.prevIdx == null ? 'First' : resting ? 'Up next' : 'Up next · no rest';
  return {
    resting,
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
       <p class="dim">${repsUnit(s.pe.exercise)}${s.weight != null ? ` · <span class="num text" data-bind="w">${fmtWeight(s.weight)}</span> ${weightUnit(s.pe.exercise)}` : ''}</p>
       <p class="dim small">Set time <span class="num text" id="setClock">0:00</span></p>`;
  return {
    panel: exercisePanel(s, 'Lifting'),
    readout,
    context: liftingContextHtml(s),
    actions: `<button class="btn-primary" data-act="done">Done</button>${squareBtn('cancel', 'Cancel this set', CROSS)}`,
  };
}

// ---------- Finish ----------
function renderFinish() {
  const f = live.finish;
  const done = live.slots.filter(isDone).length;
  const left = live.slots.filter(x => x.status === 'pending').length;
  const scale = (key, from, to) => Array.from({ length: to - from + 1 }, (_, k) => {
    const n = from + k, on = f[key] === n;
    return `<button class="scale-btn${on ? ' on' : ''}" data-act="pick" data-key="${key}" data-n="${n}" aria-pressed="${on}">${n}</button>`;
  }).join('');
  $('view-live').innerHTML = `
    ${liveHeaderHtml(null)}
    <p id="saveState" class="save-state" role="status" hidden></p>
    <section class="panel ex-panel">
      <p class="label signal">Finish</p>
      <h2 class="live-name">${escapeHtml(live.label)}</h2>
      <p class="ex-cues"><span class="num text">${fmtClock(Date.now() - live.startedAt)}</span> · ${done} set${done === 1 ? '' : 's'} logged${left ? ` · ${left} not done` : ''}</p>
    </section>
    <section class="panel finish-q">
      <p class="label">Shoulder pain <span class="dim">· worst during the workout</span></p>
      <div class="scale s11">${scale('pain', 0, 10)}</div>
      <p class="scale-ends"><span>0 none</span><span>10 worst</span></p>
    </section>
    <section class="panel finish-q">
      <p class="label">Effort <span class="dim">· the whole workout</span></p>
      <div class="scale s10">${scale('rpe', 1, 10)}</div>
      <p class="scale-ends"><span>1 very easy</span><span>10 max</span></p>
    </section>
    <label class="notes-wrap"><span class="label">Notes (optional)</span>
      <textarea id="finishNotes" rows="2" placeholder="Anything the coach should know">${escapeHtml(f.notes)}</textarea></label>
    <p id="finishHint" class="dim small" hidden>Pick shoulder pain and effort to save.</p>
    <div class="live-actions">
      <button class="btn-primary" id="finishSave" data-act="finish-save">Save workout</button>
      ${left ? squareBtn('resume', 'Back to the workout', 'M15 18l-6-6 6-6') : ''}
    </div>`;
  $('finishNotes').addEventListener('input', ev => { f.notes = ev.target.value; });
  renderSaveState();
  tick();
}

async function saveFinish() {
  const f = live.finish;
  if (f.pain == null || f.rpe == null) { show($('finishHint')); return; }
  // Every set must be saved before the workout is closed.
  for (let t = 0; t < 20 && live.slots.some(x => x.status === 'saving'); t++) await new Promise(r => setTimeout(r, 250));
  if (live.slots.some(x => x.status === 'failed' || x.status === 'saving')) {
    retryFailed();
    showToast('Some sets aren’t saved yet. Check the connection and try again.');
    return;
  }
  await withBusy($('finishSave'), 'Saving…', async () => {
    try {
      await must(sb.from('sessions').update({
        shoulder_pain: f.pain, session_rpe: f.rpe, notes: f.notes.trim() || null,
        ended_at: new Date().toISOString(),
      }).eq('id', live.sessionId));
    } catch (e) {
      console.error(e);
      showToast('Could not save. Try again.');
      return;
    }
    stopLive();
    show($('view-live'), false);
    show($('view-workout'));
    showToast('Workout saved.');
    loadWorkoutView();
  });
}

function goFinish() {
  const left = live.slots.filter(x => x.status === 'pending').length;
  if (left && !confirm(`${left} set${left > 1 ? 's' : ''} not done. Finish anyway?`)) return;
  closeList();
  live.phase = 'finish';
  live.setStartedAt = null;
  renderLive();
}

// ---------- Workout list (sheet) ----------
function openList() { renderList(); }
function closeList() { const ov = $('listSheet'); ov.classList.remove('open'); ov.innerHTML = ''; }

function renderList() {
  const ov = $('listSheet');
  const cur = live.phase === 'finish' ? null : live.slots[live.idx];
  const rows = live.list.map((pe, k) => {
    const slots = live.slots.map((x, i) => ({ x, i })).filter(o => o.x.pe === pe);
    const tag = slots[0].x.group.length > 1 ? `${pe.superset_group}${slots[0].x.group.indexOf(pe) + 1} ` : '';
    const chips = slots.map(({ x, i }) => {
      const val = `${x.weight != null ? `${fmtWeight(x.weight)}×` : ''}${amountText(x)}`;
      const w = x.warmup ? '<span class="dim" aria-hidden="true">W </span>' : '';
      if (isDone(x)) return `<button class="chip-set done" data-act="edit-from-list" data-i="${i}" aria-label="Edit ${setShort(x)}: ${val}">${w}${val}</button>`;
      if (x.status === 'skipped') return `<span class="chip-set skipped">${x.warmup ? 'warm-up ' : ''}skipped</span>`;
      return `<span class="chip-set${x === cur ? ' cur' : ''}">${w}${val}</span>`;
    }).join('');
    const hasPending = slots.some(o => o.x.status === 'pending');
    const hasSkipped = slots.some(o => o.x.status === 'skipped');
    const isCur = cur && cur.pe === pe;
    return `<li class="list-ex${isCur ? ' cur' : ''}">
        <div class="list-ex-head"><span class="list-ex-name">${tag ? `<span class="tag">${tag}</span>` : ''}${escapeHtml(pe.exercise.name)}</span>
          <span class="list-ex-btns">
            ${(hasPending || hasSkipped) && !isCur ? `<button class="btn-small" data-act="jump" data-k="${k}">Go</button>` : ''}
            ${hasPending ? `<button class="btn-small" data-act="skip" data-k="${k}">Skip</button>` : ''}
          </span></div>
        <div class="chip-sets">${chips}</div>
      </li>`;
  }).join('');
  ov.innerHTML = `<div class="sheet tall" role="dialog" aria-modal="true" aria-labelledby="listTitle">
      <div class="sheet-head"><h2 id="listTitle" class="live-name">${escapeHtml(live.label)}</h2>
        <button class="icon-btn" data-act="list-close" aria-label="Close">
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" aria-hidden="true"><path d="${CROSS}"/></svg></button></div>
      <p class="dim small">Tap a done set to edit it. W = warm-up.</p>
      ${soundToggleHtml()}
      <ol class="list-exs">${rows}</ol>
      <div class="list-foot">
        <button class="btn-primary" data-act="finish">Finish workout</button>
        <button class="btn-quiet" data-act="back">Back to plan (keep it open)</button>
        <button class="btn-link danger" data-act="discard">Discard workout</button>
      </div>
    </div>`;
  const opening = !ov.classList.contains('open');
  ov.classList.add('open');
  if (opening) ov.querySelector('[data-act="list-close"]').focus();
}

// Go to an exercise: its skipped sets come back (its warm-ups too, unless a working
// set is already done), and its first set to do is next.
function jumpTo(k) {
  const pe = live.list[k];
  const started = live.slots.some(x => x.pe === pe && !x.warmup && isDone(x));
  for (const x of live.slots) if (x.pe === pe && x.status === 'skipped' && !(x.warmup && started)) x.status = 'pending';
  const i = live.slots.findIndex(x => x.pe === pe && x.status === 'pending');
  if (i < 0) return;
  live.idx = i;
  live.phase = 'between';
  live.setStartedAt = null;
  live.restTarget = 0;
  closeList();
  renderLive();
}

// Skip the rest of an exercise (nothing is logged for it).
function skipExercise(k) {
  const pe = live.list[k];
  for (const x of live.slots) if (x.pe === pe && x.status === 'pending') x.status = 'skipped';
  if (live.phase !== 'finish' && live.slots[live.idx].pe === pe) {
    live.idx = nextPending(live.idx);
    live.setStartedAt = null;
    live.restTarget = 0;
    live.phase = live.idx < 0 ? 'finish' : 'between';
  }
  renderList();
  renderLive();
}

// Skip this exercise's remaining warm-ups and go to its first working set (or
// whatever is next). Rest from the previous set keeps running.
function skipWarmups() {
  const pe = live.slots[live.idx].pe;
  for (const x of live.slots) if (x.pe === pe && x.warmup && x.status === 'pending') x.status = 'skipped';
  live.idx = nextPending(live.idx);
  live.setStartedAt = null;
  live.phase = live.idx < 0 ? 'finish' : 'between';
  renderLive();
}

function renderEdit() {
  const ov = $('editSheet');
  if (!live?.editing) { ov.classList.remove('open'); ov.innerHTML = ''; return; }
  const d = live.editing.draft;
  ov.innerHTML = `<div class="sheet" role="dialog" aria-modal="true" aria-labelledby="editTitle">
      <h2 id="editTitle" class="live-name">Edit ${escapeHtml(d.pe.exercise.name)} · ${setShort(d)}</h2>
      ${controlsHtml(d, 'edit')}
      ${d.timed && d.target != null && d.amount !== d.target
        ? `<button class="btn-small use-target" data-act="use-target">Use target <span class="num">${fmtSecs(d.target)}</span></button>` : ''}
      <div class="sheet-actions">
        <button class="btn-quiet" data-act="edit-cancel">Cancel</button>
        <button class="btn-primary" data-act="edit-save">Save</button>
      </div>
      <button class="btn-link danger" data-act="edit-remove">Remove this set</button>
    </div>`;
  const opening = !ov.classList.contains('open');
  ov.classList.add('open');
  if (opening) ov.querySelector('[data-act="edit-save"]').focus();
}

// ---------- Events (one delegated handler) ----------
function onLiveClick(ev) {
  if (!live) return;
  if (ev.target === $('editSheet')) { live.editing = null; renderEdit(); return; } // tap outside a sheet
  if (ev.target === $('listSheet')) { closeList(); return; }
  const b = ev.target.closest('[data-act]');
  if (!b) return;
  const act = b.dataset.act;
  if (act === 'start') startSet();
  else if (act === 'done') doneSet();
  else if (act === 'cancel') cancelSet();
  else if (act === 'overview') openList();
  else if (act === 'list-close') closeList();
  else if (act === 'jump') jumpTo(Number(b.dataset.k));
  else if (act === 'skip') skipExercise(Number(b.dataset.k));
  else if (act === 'skip-warmup') skipWarmups();
  else if (act === 'type') startTyping(b);
  else if (act === 'use-target') { live.editing.draft.amount = live.editing.draft.target; renderEdit(); }
  else if (act === 'edit-from-list') openEdit(Number(b.dataset.i));
  else if (act === 'finish') goFinish();
  else if (act === 'back') backToPlan();
  else if (act === 'discard') discardLive();
  else if (act === 'edit-remove') removeSet();
  else if (act === 'pick') { live.finish[b.dataset.key] = Number(b.dataset.n); renderFinish(); }
  else if (act === 'finish-save') saveFinish();
  else if (act === 'resume') { live.idx = nextPending(-1); live.phase = 'between'; live.restTarget = 0; renderLive(); }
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
$('listSheet').addEventListener('click', onLiveClick);
document.addEventListener('keydown', ev => {
  if (ev.key !== 'Escape' || !live) return;
  if (live.editing) { live.editing = null; renderEdit(); }   // one Escape closes one layer
  else if ($('listSheet').classList.contains('open')) closeList();
});
