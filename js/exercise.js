// exercise.js: how an exercise is described, wherever it shows: its units ("lb each",
// "reps / leg"), the equipment a workout needs ("What you'll need"), and the details
// sheet (full notes, how to do it, a video search), opened by tapping its name.
// Uses the exercise's dumbbells, gear and how_to columns; copes with them being empty.

let infoOpener = null; // selector for the button that opened the sheet, to give focus back

function resetExerciseState() {
  closeInfo();
}

// ---------- Units ----------
// "lb each" only when two dumbbells are held (unknown counts as two), else "lb".
const weightUnit = ex => (ex.equipment === 'dumbbell' && ex.dumbbells !== 1 ? 'lb each' : 'lb');

// " / leg", " / arm" or " / side" when each side is counted on its own, else '' (a total).
function sideText(ex) {
  if (!ex.per_side) return '';
  if (['lunge', 'squat', 'hinge', 'calves'].includes(ex.pattern)) return ' / leg';
  if (['core', 'mobility', 'conditioning'].includes(ex.pattern) || !ex.pattern) return ' / side';
  return ' / arm';
}
const repsUnit = ex => `reps${sideText(ex)}`;

// ---------- What you'll need ----------
// From a session's planned exercises and their targets, warm-ups included. Exercises are
// done one at a time, so the same dumbbells serve several; a single is left out when that
// size is already there as a pair. Barbell lifts list their total weights, lightest first.
function gearFor(list, targets) {
  const pairs = new Set(), singles = new Set(), other = new Set();
  const barbell = new Map(); // exercise name -> its weights
  for (const pe of list) {
    const ex = pe.exercise;
    const t = targets.get(pe.id);
    const weights = [...warmupSets(pe, t).map(w => w.weight), t.load].filter(w => w > 0);
    if (ex.equipment === 'dumbbell') {
      for (const w of weights) (ex.dumbbells === 1 ? singles : pairs).add(w);
    } else if (ex.equipment === 'barbell') {
      barbell.set(ex.name, new Set([...(barbell.get(ex.name) || []), ...weights]));
    } else if (ex.equipment === 'band') {
      other.add('band');
    }
    for (const g of ex.gear || []) other.add(g);
  }
  return {
    pairs: [...pairs].sort((a, b) => b - a),
    singles: [...singles].filter(w => !pairs.has(w)).sort((a, b) => b - a),
    barbell: [...barbell].map(([name, w]) => ({ name, weights: [...w].sort((a, b) => a - b) })),
    other: [...other],
  };
}

function gearPanel(list, targets) {
  const g = gearFor(list, targets);
  const nums = (weights, sep) => `<span class="num">${weights.map(fmtWeight).join(sep)}</span> <span class="dim">lb</span>`;
  const rows = [];
  if (g.pairs.length) rows.push(['Dumbbell pairs', nums(g.pairs, ' · ')]);
  if (g.singles.length) rows.push([g.singles.length > 1 ? 'Single dumbbells' : 'Single dumbbell', nums(g.singles, ' · ')]);
  for (const b of g.barbell) rows.push([b.name, b.weights.length ? `${nums(b.weights, ' → ')} <span class="dim">total</span>` : 'Barbell']);
  if (g.other.length) {
    const text = g.other.join(', ');
    rows.push(['Also', escapeHtml(text[0].toUpperCase() + text.slice(1))]);
  }
  if (!rows.length) return '';
  return `<section class="panel gear" aria-labelledby="gearTitle">
      <h3 class="label" id="gearTitle">What you’ll need</h3>
      <dl>${rows.map(([k, v]) => `<div><dt>${escapeHtml(k)}</dt><dd>${v}</dd></div>`).join('')}</dl>
    </section>`;
}

// ---------- Details sheet ----------
const INFO_ICON = '<svg class="info-icon" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 7.5h.01"/></svg>';

// The exercise name as a button that opens its details.
const infoButton = pe => `<button class="info-btn" data-info="${pe.id}" aria-haspopup="dialog">${escapeHtml(pe.exercise.name)}&nbsp;${INFO_ICON}</button>`;

const videoSearchUrl = name => `https://www.youtube.com/results?search_query=${encodeURIComponent(`how to ${name}`)}`;

function openInfo(pe) {
  const ex = pe.exercise;
  const notes = [
    ...targetsFor(pe).notes,
    pe.target_rir != null ? `Stop with ${pe.target_rir} in the tank` : '',
    ex.shoulder_note || '',
    pe.notes || '',
  ].filter(Boolean);
  const ov = $('infoSheet');
  ov.innerHTML = `<div class="sheet tall info-sheet" role="dialog" aria-modal="true" aria-labelledby="infoTitle">
      <div class="sheet-head"><h2 id="infoTitle" class="live-name">${escapeHtml(ex.name)}</h2>
        <button class="icon-btn" data-info-close aria-label="Close">
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg></button></div>
      ${notes.length ? `<section><h3 class="label">Notes</h3><ul>${notes.map(n => `<li>${escapeHtml(n)}</li>`).join('')}</ul></section>` : ''}
      ${ex.how_to ? `<section><h3 class="label">How to</h3><p>${escapeHtml(ex.how_to)}</p></section>` : ''}
      <a class="btn-quiet video-link" href="${videoSearchUrl(ex.name)}" target="_blank" rel="noopener">Search YouTube for this exercise</a>
    </div>`;
  infoOpener = `[data-info="${pe.id}"]`;
  ov.classList.add('open');
  ov.querySelector('[data-info-close]').focus();
}

function closeInfo() {
  const ov = $('infoSheet');
  if (!ov.classList.contains('open')) return;
  ov.classList.remove('open');
  ov.innerHTML = '';
  document.querySelector(infoOpener)?.focus();
  infoOpener = null;
}

document.addEventListener('click', ev => {
  const b = ev.target.closest('[data-info]');
  if (b) {
    const pe = [...plannedBySession.values()].flat().find(x => x.id === b.dataset.info);
    if (pe) openInfo(pe);
  } else if (ev.target === $('infoSheet') || ev.target.closest('[data-info-close]')) {
    closeInfo();
  }
});
document.addEventListener('keydown', ev => { if (ev.key === 'Escape') closeInfo(); });
