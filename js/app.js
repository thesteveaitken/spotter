// app.js: sign-in, sign-out, and start-up. Loaded last.
// There is no guest mode: with no session, only the sign-in screen shows.

// ---------- Auth ----------
function showSignIn() {
  user = null;
  closeMenu();
  show($('loading'), false);
  show($('app'), false);
  show($('signIn'));
  $('password').value = '';
  show($('signInError'), false);
}

function showApp(sessionUser) {
  const firstLoad = !user || user.id !== sessionUser.id;
  user = sessionUser;
  show($('loading'), false);
  show($('signIn'), false);
  show($('app'));
  if (firstLoad) {
    // Token refreshes also fire auth events; only reload data for a new user.
    // Each file clears its own state, so one person's data never shows for the next.
    // New per-user state goes in that file's reset function.
    resetExerciseState();
    resetPlanState();
    resetProgressionState();
    resetWorkoutState();
    resetLiveState();
    resetHistoryState();
    resetOverviewState();
    resetActivitiesState();
    show($('view-live'), false);
    showView('workout');
    loadWorkoutView();
    syncActivities(); // rides from Garmin / intervals.icu; redraws if any changed
  }
}

$('signInForm').addEventListener('submit', ev => {
  ev.preventDefault();
  const email = $('email').value.trim();
  const password = $('password').value;
  const err = $('signInError');
  show(err, false);
  if (!email || !password) {
    err.textContent = 'Enter your email and password.';
    show(err);
    return;
  }
  if (SUPABASE_URL.includes('YOUR-PROJECT')) {
    err.textContent = 'Supabase isn’t configured yet: set SUPABASE_URL in js/core.js.';
    show(err);
    return;
  }
  withBusy($('signInBtn'), 'Signing in…', async () => {
    const { error } = await sb.auth.signInWithPassword({ email, password });
    if (error) {
      // 400 invalid_credentials covers both a wrong email and a wrong password.
      err.textContent = error.status === 400 ? 'Email or password is wrong.' : 'Could not sign in. Try again.';
      show(err);
    }
    // On success, onAuthStateChange below shows the app.
  });
});

// ---------- Menu (top right) ----------
// A disclosure panel: the button says whether it's open; Escape or a tap outside
// closes it; picking an item closes it too.
function openMenu() {
  $('menuUser').textContent = user?.email || '';
  show($('menu'));
  $('menuBtn').setAttribute('aria-expanded', 'true');
  $('menu').querySelector('.menu-item').focus();
}

function closeMenu(refocus = false) {
  if ($('menu').hidden) return;
  show($('menu'), false);
  $('menuBtn').setAttribute('aria-expanded', 'false');
  if (refocus) $('menuBtn').focus();
}

$('menuBtn').addEventListener('click', () => ($('menu').hidden ? openMenu() : closeMenu()));
document.addEventListener('click', ev => {
  if (ev.target.closest('.menu-item') || !ev.target.closest('.menu-wrap')) closeMenu();
});
document.addEventListener('keydown', ev => {
  if (ev.key === 'Escape' && !$('menu').hidden) closeMenu(true);
});

$('signOutBtn').addEventListener('click', () => {
  withBusy($('signOutBtn'), null, async () => {
    const { error } = await sb.auth.signOut();
    if (error) showToast('Could not sign out. Try again.');
  });
});

// Fires on load (INITIAL_SESSION, with the saved session if any), on sign-in,
// on sign-out and on token refresh. Deferred with setTimeout: supabase-js can
// deadlock if other Supabase calls are made synchronously inside this callback.
sb.auth.onAuthStateChange((_event, session) => {
  setTimeout(() => {
    if (session?.user) showApp(session.user);
    else showSignIn();
  }, 0);
});
