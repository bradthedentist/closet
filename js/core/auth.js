// Google sign-in for a static PWA: OAuth 2.0 token flow by full-page REDIRECT (works in iOS home-screen mode where
// popups are unreliable). Scope is drive.file ONLY. Google access tokens last ~1 h and a browser-only app cannot hold
// a refresh token (that needs a client secret / backend), so "stay signed in" works like this:
//  - the access token is kept in localStorage until it expires, so closing and reopening the app within the hour
//    needs no Google trip at all (it used to live in sessionStorage, which iOS clears when the app is closed);
//  - her email is kept in localStorage (login_hint) so Google can pick her account without the chooser;
//  - when the token has expired, one silent redirect (prompt=none + login_hint) gets a new token while her Google
//    session is still valid; only if Google needs her does the app show its sign-in screen.
// The token is never logged. Sign out removes the token and the remembered email from this device.
export const SCOPE = 'https://www.googleapis.com/auth/drive.file';
const BROAD = ['https://www.googleapis.com/auth/drive', 'https://www.googleapis.com/auth/drive.readonly', 'https://www.googleapis.com/auth/drive.metadata', 'https://www.googleapis.com/auth/drive.metadata.readonly', 'https://www.googleapis.com/auth/drive.photos.readonly', 'https://www.googleapis.com/auth/drive.appdata', 'https://www.googleapis.com/auth/drive.scripts', 'https://www.googleapis.com/auth/drive.apps.readonly'];
export const AUTH_ENDPOINT = 'https://accounts.google.com/o/oauth2/v2/auth';
export const PENDING_KEY = 'closet.oauth.pending', TOKEN_KEY = 'closet.oauth.token', RETURN_KEY = 'closet.oauth.return';
export const HINT_KEY = 'closet.loginHint', SILENT_KEY = 'closet.silentAttempt', SIGNED_OUT_KEY = 'closet.signedOut';
export const PENDING_MAX_AGE_MS = 15 * 60 * 1000;   // a sign-in round trip older than this is ignored
export const SILENT_RETRY_MS = 10 * 60 * 1000;      // after a silent attempt that never came back, wait before retrying
export const INTERACTIVE_ERRORS = /^(interaction_required|login_required|consent_required|account_selection_required)$/;

export function redirectUriFor(loc) {
  // Must exactly match a redirect URI registered on the OAuth client.
  if (loc.origin === 'http://localhost:8080') return 'http://localhost:8080/';
  const base = loc.origin + loc.pathname.replace(/[^/]*$/, '');
  return base + 'oauth.html';
}
export function buildAuthUrl({ clientId, redirectUri, state, prompt, loginHint, hd }) {
  const p = new URLSearchParams({ client_id: clientId, redirect_uri: redirectUri, response_type: 'token', scope: SCOPE, state, include_granted_scopes: 'false' });
  if (prompt !== undefined && prompt !== null) p.set('prompt', prompt);
  if (loginHint) p.set('login_hint', loginHint);
  if (hd) p.set('hd', hd);
  return AUTH_ENDPOINT + '?' + p.toString();
}
// Validates the redirect fragment. Rejects state mismatch, errors, and any grant broader than drive.file.
export function parseAuthFragment(fragment, expectedState, nowMs) {
  const p = new URLSearchParams(String(fragment || '').replace(/^#/, ''));
  if (!p.get('state') || p.get('state') !== expectedState) return { ok: false, error: 'state_mismatch' };
  if (p.get('error')) return { ok: false, error: p.get('error') };
  const token = p.get('access_token'), scopes = (p.get('scope') || '').split(/\s+/).filter(Boolean);
  if (!token || (p.get('token_type') || '').toLowerCase() !== 'bearer') return { ok: false, error: 'no_token' };
  if (!scopes.includes(SCOPE)) return { ok: false, error: 'drive_file_not_granted' };
  const broad = scopes.filter((s) => BROAD.includes(s));
  if (broad.length) return { ok: false, error: 'scope_too_broad', broad };
  const expiresIn = Math.max(0, Math.min(Number(p.get('expires_in')) || 0, 3600 * 24));
  return { ok: true, token, expiresAt: nowMs + expiresIn * 1000, scopes };
}
export function randomState() { const b = crypto.getRandomValues(new Uint8Array(16)); return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join(''); }

// Pure boot decision (unit-tested). Returns one of:
//  'signed_in'       a valid token is on this device -> open the closet, no Google trip
//  'silent'          remembered device, token missing/expired -> one prompt=none redirect
//  'welcome'         show the app's sign-in screen
//  'welcome_expired' silent renewal was refused by Google -> sign-in screen with a short note
export function decideBoot({ hasToken, hint, signedOut, silentAt, result, now }) {
  if (result) {
    if (result.ok) return hasToken ? 'signed_in' : 'welcome';
    if (result.error === 'no_pending_sign_in' || result.error === 'pending_expired') result = null; // stray/old fragment: ignore
    else if (result.silent && INTERACTIVE_ERRORS.test(result.error || '')) return 'welcome_expired';
    else return 'welcome';
  }
  if (hasToken) return 'signed_in';
  if (signedOut || !hint) return 'welcome';
  if (silentAt && now - silentAt < SILENT_RETRY_MS && now >= silentAt) return 'welcome';
  return 'silent';
}

const readJSON = (store, key) => { try { return JSON.parse(store.getItem(key) || 'null'); } catch (e) { return null; } };

export function createAuth({ clientId, hd, storage = sessionStorage, local = localStorage, location: loc = location, now = () => Date.now() }) {
  // Token: localStorage (survives closing the app). A token left in sessionStorage by the previous version is migrated.
  let mem = readJSON(local, TOKEN_KEY);
  if (!mem) { const old = readJSON(storage, TOKEN_KEY); if (old) { mem = old; try { local.setItem(TOKEN_KEY, JSON.stringify(old)); } catch (e) {} } }
  try { storage.removeItem(TOKEN_KEY); } catch (e) {}
  const saveToken = () => { if (mem) local.setItem(TOKEN_KEY, JSON.stringify(mem)); else local.removeItem(TOKEN_KEY); };
  const dropToken = () => { mem = null; try { saveToken(); } catch (e) {} };

  function start({ silent = false, returnTo = loc.search || '' } = {}) {
    const state = randomState();
    // Pending state goes to localStorage so the round trip survives even if the browser drops sessionStorage.
    local.setItem(PENDING_KEY, JSON.stringify({ state, at: now(), silent, returnTo }));
    try { storage.removeItem(PENDING_KEY); } catch (e) {}
    if (silent) local.setItem(SILENT_KEY, String(now())); else { local.removeItem(SILENT_KEY); local.removeItem(SIGNED_OUT_KEY); }
    const hint = local.getItem(HINT_KEY) || '';
    // Interactive: with a remembered email, omit prompt so Google only asks when it must; never force the chooser then.
    loc.assign(buildAuthUrl({ clientId, redirectUri: redirectUriFor(loc), state, prompt: silent ? 'none' : (hint ? undefined : 'select_account'), loginHint: hint, hd }));
  }
  // Call on load. Consumes a fragment handed over by oauth.html (localStorage, or sessionStorage from the previous
  // version) or present on this page.
  function consume() {
    let frag = local.getItem(RETURN_KEY) || storage.getItem(RETURN_KEY); local.removeItem(RETURN_KEY); try { storage.removeItem(RETURN_KEY); } catch (e) {}
    if (!frag && /access_token=|error=/.test(loc.hash)) { frag = loc.hash; history.replaceState(null, '', loc.pathname + loc.search); }
    if (!frag) return null;
    let pend = readJSON(local, PENDING_KEY) || readJSON(storage, PENDING_KEY);
    local.removeItem(PENDING_KEY); try { storage.removeItem(PENDING_KEY); } catch (e) {}
    if (!pend) return { ok: false, error: 'no_pending_sign_in' };
    if (!(now() - pend.at < PENDING_MAX_AGE_MS)) return { ok: false, error: 'pending_expired', returnTo: pend.returnTo };
    const r = parseAuthFragment(frag, pend.state, now());
    if (r.ok) { mem = { token: r.token, expiresAt: r.expiresAt }; saveToken(); local.removeItem(SILENT_KEY); local.removeItem(SIGNED_OUT_KEY); }
    r.silent = pend.silent; r.returnTo = pend.returnTo; return r;
  }
  const token = () => (mem && mem.expiresAt - 60000 > now() ? mem.token : null);
  const remainingMs = () => (mem ? mem.expiresAt - now() : 0);
  function signOut() { const t = mem && mem.token; dropToken(); local.removeItem(HINT_KEY); local.removeItem(SILENT_KEY); local.removeItem(PENDING_KEY); local.setItem(SIGNED_OUT_KEY, '1');
    if (t) try { fetch('https://oauth2.googleapis.com/revoke', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'token=' + encodeURIComponent(t) }).catch(() => {}); } catch (e) {} }
  function rememberHint(email) { if (email) { local.setItem(HINT_KEY, email); local.removeItem(SIGNED_OUT_KEY); } }
  function expire() { dropToken(); } // token rejected by Drive: forget it, keep the remembered email for silent renewal
  function bootDecision(result) {
    const silentAt = Number(local.getItem(SILENT_KEY)) || 0;
    return decideBoot({ hasToken: !!token(), hint: local.getItem(HINT_KEY) || '', signedOut: !!local.getItem(SIGNED_OUT_KEY), silentAt, result, now: now() });
  }
  return { start, consume, token, remainingMs, signOut, rememberHint, expire, bootDecision, hint: () => local.getItem(HINT_KEY) || '', hasHint: () => !!local.getItem(HINT_KEY) };
}
