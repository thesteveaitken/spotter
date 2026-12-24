// core.js: Supabase client, shared helpers, shared state and toast.
// Loaded first; every other file uses it. Load order: core, ..., app (last).
//
// No build step: index.html loads styles.css and the js/ files as plain
// scripts that share globals. Row-level security (supabase/schema.sql)
// decides what each user can see, so the publishable key below is safe to
// publish. Never put the secret / service role key in any app file.

// Supabase dashboard → Project Settings → API
const SUPABASE_URL = 'https://tfmxdbxgqxahsgxckqpl.supabase.co';
const SUPABASE_PUBLISHABLE_KEY = 'sb_publishable_eZCbNVAw4FopFUPjJqvxOQ_yYEc59Q9';

const sb = window.supabase.createClient(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY);

// ---------- Helpers ----------
const $ = id => document.getElementById(id);
const pad2 = n => String(n).padStart(2, '0');
const ymd = d => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`; // LOCAL date, YYYY-MM-DD
function todayStr() { return ymd(new Date()); }
// ISO weekday (1 = Mon ... 7 = Sun), as planned_sessions.day_of_week uses. JS getDay() is 0 = Sun.
const isoDow = d => d.getDay() || 7;
const dayStart = dateStr => new Date(dateStr + 'T00:00:00'); // local midnight
function addDays(dateStr, n) {
  const d = dayStart(dateStr);
  d.setDate(d.getDate() + n);
  return ymd(d);
}
// The Monday of a date's ISO week (YYYY-MM-DD). Weeks run Mon–Sun throughout the app.
const weekOf = dateStr => addDays(dateStr, 1 - isoDow(dayStart(dateStr)));
const fmtDate = dateStr => dayStart(dateStr).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }); // "Dec 16"
const fmtDay = dateStr => dayStart(dateStr).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' }); // "Wed, Dec 16"
const fmtDayLong = dateStr => dayStart(dateStr).toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' }); // "Wednesday, December 16"

// A new row id made in the browser, so the app knows a new row's id without reading it back.
// The fallback is for plain-http pages (a phone testing against the Mac's LAN address), which lack randomUUID.
const newId = () => (crypto.randomUUID ? crypto.randomUUID()
  : 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => { const r = Math.random() * 16 | 0; return (c === 'x' ? r : (r & 3 | 8)).toString(16); }));

function escapeHtml(str) {
  const div = document.createElement('div');
  div.textContent = str;
  return div.innerHTML;
}

// Show or hide an element with the `hidden` attribute (styles.css makes [hidden] always win).
// Never set style.display; start hidden markup with `hidden`.
function show(el, on = true) { el.hidden = !on; }

// ---------- State ----------
let user = null;          // signed-in Supabase user

// ---------- Toast ----------
let toastTimer = null;
function showToast(msg) {
  const t = $('toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), 2200);
}

// Run `work` with `btn` disabled (and its text swapped to `busyText`, if given), then put it back.
// Handlers keep their own try/catch inside `work`.
async function withBusy(btn, busyText, work) {
  const label = btn.textContent;
  btn.disabled = true;
  if (busyText) btn.textContent = busyText;
  try {
    return await work();
  } finally {
    if (busyText) btn.textContent = label;
    btn.disabled = false;
  }
}

// ---------- Data access ----------
// Supabase calls resolve to { data, error } rather than throwing; this turns
// errors into exceptions so callers can use try/catch + toast.
async function must(query) {
  const { data, error } = await query;
  if (error) throw error;
  return data;
}
