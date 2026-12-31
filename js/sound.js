// sound.js: the rest-over sounds in the live workout, and the setting that turns them on
// or off (menu, and the workout list, as the menu is hidden during a workout). Tones are
// made with Web Audio, so there are no sound files. The setting is kept on this device.

// Seconds past the planned rest: rest is up, then a reminder at 15 and every 10 after that,
// quiet from 2 minutes over (a deliberate break).
const REST_CUES = [0];
for (let s = 15; s < 120; s += 10) REST_CUES.push(s);
const CUE_LATE = 2;             // a cue noticed later than this (app was in the background) is dropped
const SOUND_KEY = 'spotter-sounds';
// The one sound, for every cue: a sonar ping with two fading echoes, played twice.
// [start s, length s, volume]; the pitch is high enough for a phone speaker over music.
const PING_HZ = 1480;
const PING = [[0, 0.5, 0.9], [0.35, 0.45, 0.4], [0.7, 0.4, 0.18]];
const TONE = [...PING, ...PING.map(([at, length, volume]) => [at + 1.15, length, volume])];

let soundOn = true;    // the setting; on unless turned off
try { soundOn = localStorage.getItem(SOUND_KEY) !== 'off'; } catch { /* no storage: stays on */ }
let audioCtx = null;   // made on the first tap that needs it
let lastRestOver = null; // seconds past the planned rest at the previous tick; null = not resting then

// Browsers only allow sound after a tap, so every tap in a workout keeps the audio ready.
// "playback": on iPhone, meant to be heard even when the phone is on silent.
function unlockSound() {
  try {
    if (navigator.audioSession) navigator.audioSession.type = 'playback';
    audioCtx ||= new (window.AudioContext || window.webkitAudioContext)();
    if (audioCtx.state !== 'running') return audioCtx.resume().catch(() => {});
  } catch (e) {
    console.warn('Sound is not available:', e);
  }
  return Promise.resolve();
}

function playTone() {
  if (audioCtx?.state !== 'running') return;
  const now = audioCtx.currentTime + 0.02;
  for (const [at, length, volume] of TONE) {
    const osc = audioCtx.createOscillator(), gain = audioCtx.createGain();
    osc.type = 'sine';
    osc.frequency.value = PING_HZ;
    gain.gain.setValueAtTime(0, now + at);
    gain.gain.linearRampToValueAtTime(volume, now + at + 0.005);
    gain.gain.exponentialRampToValueAtTime(0.001, now + at + length); // rings out
    osc.connect(gain).connect(audioCtx.destination);
    osc.start(now + at);
    osc.stop(now + at + length);
  }
}

// Called every tick of the live workout with the seconds past the planned rest (negative
// while resting), or null when not resting. Plays a cue as its moment passes, once.
function restSound(over) {
  const before = lastRestOver;
  lastRestOver = over;
  if (over == null || before == null || !soundOn) return;
  const cue = REST_CUES.findLast(c => before < c && over >= c);
  if (cue != null && over - cue <= CUE_LATE) playTone();
}

// The workout has ended or been left: let go of the audio.
function stopSound() {
  lastRestOver = null;
  if (audioCtx?.state === 'running') audioCtx.suspend().catch(() => {});
}

// ---------- The setting ----------
const soundToggleHtml = () => `<button class="sound-toggle" role="switch" aria-checked="${soundOn}" data-sound-toggle>
    <span>Rest sounds</span><span class="sound-state" aria-hidden="true">${soundOn ? 'On' : 'Off'}</span></button>`;

function setSound(on) {
  soundOn = on;
  try { localStorage.setItem(SOUND_KEY, on ? 'on' : 'off'); } catch { /* lasts for this visit */ }
  document.querySelectorAll('[data-sound-toggle]').forEach(b => {
    b.setAttribute('aria-checked', String(on));
    b.querySelector('.sound-state').textContent = on ? 'On' : 'Off';
  });
  if (on) unlockSound().then(() => playTone()); // hear it, to check the volume
}

$('menuSound').innerHTML = soundToggleHtml();
document.addEventListener('click', ev => {
  if (ev.target.closest('[data-sound-toggle]')) setSound(!soundOn);
  else if (live && soundOn) unlockSound();
}, true); // capture: runs even if a handler redraws the button away
