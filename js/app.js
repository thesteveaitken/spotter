// app.js: sign-in, sign-out, and start-up. Loaded last.
// There is no guest mode: with no session, only the sign-in screen shows.

// ---------- Auth ----------
function showSignIn() {
  user = null;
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
    // When screens arrive, each file gets a reset...State() called here, so one
    // person's data never shows for the next.
    $('whoEmail').textContent = user.email || '';
    connectionCheck();
  }
}

// Temporary: one read through RLS to prove the keys, sign-in and policies work.
// Expect 21 standard exercises. Removed when the Today screen arrives.
async function connectionCheck() {
  const el = $('connCheck');
  try {
    const rows = await must(sb.from('exercises').select('id').is('user_id', null));
    el.textContent = `Database OK: ${rows.length} standard exercises.`;
  } catch (e) {
    console.error(e);
    el.textContent = `Database check failed: ${e.message || e}`;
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
