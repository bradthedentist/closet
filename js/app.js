// Closet app shell: sign-in, Drive-backed catalog, B-style grouped portrait closet, D-style side-by-side outfits,
// original-photo add & bundle import, item view, settings.
import { CLIENT_ID, HOSTED_DOMAIN, APP_VERSION } from '../config.js';
import * as C from './core/catalog.js';
import * as Z from './core/sizes.js';
import { CATEGORIES } from './core/policy.js';
import { sha256Hex, md5Hex, uuid } from './core/hash.js';
import { createDrive, AuthError } from './core/drive.js';
import { createStore } from './core/store.js';
import { createImportQueue, putDerivedFile, fileProps, ROLE_FOLDER } from './core/import-queue.js';
import { createBundleImport } from './core/bundle-import.js';
import { createPhotoUpdate, PHOTO_UPDATE_SCHEMA } from './core/photo-update.js';
import * as ST from './core/sets.js';
import { createAuth } from './core/auth.js';
import { openKV } from './core/idb.js';
import { createMockDrive } from './core/mock-drive.js';
import * as Prep from './ml/photo-prep.js';
import { esc, $, $$, ICON, toast, sheet, fmtDate, fmtMB } from './ui.js';

const auth = createAuth({ clientId: CLIENT_ID, hd: HOSTED_DOMAIN });
const authResult = auth.consume();
if (authResult && authResult.returnTo !== undefined && authResult.returnTo !== location.search) history.replaceState(null, '', location.pathname + (authResult.returnTo || '') + location.hash);
const P = new URLSearchParams(location.search);
const MODE = P.get('local') === '1' ? 'local' : P.get('test') === '1' ? 'test' : 'prod';
const db = openKV('closet-app-' + MODE);
const S = { who: 'romy', tab: 'closet', seg: 'all', cat: 'all', outfitCat: 'all', search: '', showSearch: false, email: '', layout: null, store: null, drive: null, busy: false, draft: null };
const app = $('#app'), tabbar = $('#tabbar');
let ML = null;
const lazyML = async () => (ML = ML || (await import('./ml/classifier.js')));
if (MODE !== 'prod') $('#testbar').classList.remove('hidden');
if (MODE === 'local') $('#testbar').textContent = 'DEVICE-ONLY DEMO · nothing is saved to Drive · gone on reload';

if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => {});

// Size filters are per person and last for this browser session only.
const SIZE_FILTER_KEY = 'closet.sizeFilters.' + MODE;
S.sizeFilters = { romy: [], elsie: [] };
try {
  const saved = JSON.parse(sessionStorage.getItem(SIZE_FILTER_KEY) || '{}');
  for (const w of ['romy', 'elsie']) if (saved && Array.isArray(saved[w])) S.sizeFilters[w] = saved[w].filter((v) => typeof v === 'string');
} catch (e) {}
function setSizeFilter(who, values) {
  S.sizeFilters[who] = values;
  try { sessionStorage.setItem(SIZE_FILTER_KEY, JSON.stringify(S.sizeFilters)); } catch (e) {}
}

// ---------------------------------------------------------------- images (Drive -> IndexedDB cache -> object URL)
const urls = new Map(), inflight = new Map();
const CONTAIN_CATS = new Set(['shoes', 'bags', 'accessories']);
// Always show the ORIGINAL photo (never legacy cutout PNGs, e.g. Denim jacket uses its uncropped display copy).
function photoFile(it, preferFull = false) {
  if (!it || !it.files) return null;
  if (preferFull) return it.files.display || it.files.original || it.files.thumb || null;
  if (it.files.thumb && it.files.thumb.mimeType === 'image/jpeg') return it.files.thumb;
  return it.files.display || it.files.original || it.files.thumb || null;
}
async function blobFor(f) {
  const key = f.id + ':' + f.size;
  let b = await db.blobs.get(key).catch(() => null);
  if (!b) { b = await S.drive.download(f.id); db.blobs.set(key, b).catch(() => {}); }
  return b;
}
function urlFor(f) {
  if (!f) return Promise.resolve(null);
  const key = f.id + ':' + f.size;
  if (urls.has(key)) return Promise.resolve(urls.get(key));
  if (!inflight.has(key)) inflight.set(key, blobFor(f).then((b) => { const u = URL.createObjectURL(b); urls.set(key, u); inflight.delete(key); return u; }).catch((e) => { inflight.delete(key); throw e; }));
  return inflight.get(key);
}
function setImg(img, f) { if (!f) return; urlFor(f).then((u) => { if (u) img.src = u; }).catch((e) => { if (e instanceof AuthError) onAuthLost(); }); }
function hydrate(root = app) {
  $$('img[data-photo]', root).forEach((img) => {
    if (img.dataset.photo === 'set') {
      const st = cat() && ST.setsOf(cat()).find((x) => x.id === img.dataset.set);
      if (st && st.photo) setImg(img, img.dataset.full && st.photo.original ? st.photo.original : st.photo.thumb);
      img.removeAttribute('data-photo'); return;
    }
    const it = item(img.dataset.item); if (!it) return;
    const f = photoFile(it, img.dataset.photo === 'full');
    setImg(img, f); img.removeAttribute('data-photo');
  });
}
const cat = () => S.store && S.store.get();
const item = (id) => cat() && cat().items.find((x) => x.id === id);
// Romy | Elsie switch. Romy's views only ever show Romy's items (items without owner), Elsie's only owner:'elsie'.
const whoName = (w = S.who) => (w === 'elsie' ? 'Elsie' : 'Romy');
const whoSwitchHtml = () => '<div class="seg who" role="tablist" aria-label="Whose closet"><button role="tab" data-who="romy" class="' + (S.who === 'romy' ? 'on' : '') + '">Romy</button><button role="tab" data-who="elsie" class="' + (S.who === 'elsie' ? 'on' : '') + '">Elsie</button></div>';
function setWho(w) {
  if (w !== 'romy' && w !== 'elsie') return;
  if (w !== S.who) { S.who = w; S.cat = 'all'; S.outfitCat = 'all'; S.seg = 'all'; S.search = ''; try { localStorage.setItem('closet.who.' + MODE, w); } catch (e) {} }
}

// ---------------------------------------------------------------- boot / auth
function welcome(msg) {
  tabbar.classList.add('hidden');
  const setup = !CLIENT_ID || /REPLACE/.test(CLIENT_ID);
  app.innerHTML = '<div class="welcome"><h1>Closet</h1><p>Your clothes in clean portrait cards, grouped by category, with side-by-side outfit boards. Keep pieces you’re considering separate from what you own.</p>' +
    (msg ? '<div class="banner" style="margin:16px 0 0">' + esc(msg) + '</div>' : '') +
    '<button class="btn dark" id="signin" ' + (setup ? 'disabled' : '') + '>' + (auth.hasHint() ? 'Continue as ' + esc(auth.hint()) : 'Sign in with Google') + '</button>' +
    (setup ? '<small>Setup not finished: the sign-in client ID is missing.</small>' : '') +
    '<small>Private to you. The app stores photos in its own folder in your Google Drive (“' + (MODE === 'test' ? 'Closet (app) TEST' : 'Closet (app)') + '”) and can only see files it created there — never the rest of your Drive. Photos are analyzed on this device; nothing is sent to other services.</small>' +
    (MODE === 'prod' ? '' : '<small>Mode: ' + esc(MODE) + '</small>') + '</div>';
  const b = $('#signin'); if (b) b.onclick = () => auth.start({ silent: false });
}
function onAuthLost() {
  if (S.authLost) return; S.authLost = true; auth.expire();
  const bn = document.createElement('div'); bn.className = 'banner'; bn.id = 'authbanner';
  bn.innerHTML = '<span>Google sign-in expired.</span><button>Continue</button>';
  bn.querySelector('button').onclick = () => auth.start({ silent: auth.hasHint() });
  const v = $('.view'); if (v) v.prepend(bn); else welcome('Google sign-in expired.');
}
async function boot() {
  if (MODE === 'local') {
    const mock = createMockDrive({ checksums: 'both' });
    S.drive = createDrive({ fetch: mock.fetch, getToken: async () => 'mock-token', sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 50))) });
    S.email = 'device-only demo';
  } else {
    const next = auth.bootDecision(authResult);
    if (next === 'silent') return auth.start({ silent: true });
    if (next !== 'signed_in') {
      if (next === 'welcome_expired') return welcome('Google needs you to confirm your sign-in on this device. Tap Continue.');
      if (authResult && !authResult.ok) {
        if (authResult.error === 'scope_too_broad') return welcome('Google granted more access than this app allows, so it was not used. Please try again.');
        if (authResult.error === 'access_denied') return welcome('Sign-in was cancelled.');
        if (!/^(no_pending_sign_in|pending_expired)$/.test(authResult.error) && !(authResult.silent && /^(interaction_required|login_required|consent_required|account_selection_required)$/.test(authResult.error))) return welcome('Sign-in did not finish (' + authResult.error + '). Please try again.');
      }
      return welcome();
    }
    S.drive = createDrive({ fetch: (u, i) => fetch(u, i), getToken: async () => auth.token() });
  }
  app.innerHTML = '<div class="welcome"><h1>Closet</h1><p style="display:flex;align-items:center;gap:10px"><span class="spinner"></span>Opening your closet…</p></div>';
  try {
    if (MODE !== 'local') {
      const a = await S.drive.about().catch(() => null);
      S.email = (a && a.user && a.user.emailAddress) || auth.hint() || '';
      if (a && a.user && a.user.emailAddress) auth.rememberHint(a.user.emailAddress);
    }
    S.layout = await S.drive.ensureLayout(MODE);
    S.store = createStore({ drive: S.drive, layout: S.layout, mode: MODE, cache: db.kv });
    S.store.onChange(() => render());
    await S.store.load();
    try { S.who = localStorage.getItem('closet.who.' + MODE) === 'elsie' ? 'elsie' : 'romy'; } catch (e) {}
    loadDrafts();
    tabbar.classList.remove('hidden');
    window.addEventListener('hashchange', render);
    render();
  } catch (e) {
    if (e instanceof AuthError) { auth.expire(); return welcome('Your Google sign-in expired. Please sign in again.'); }
    welcome('Could not open your closet: ' + (e && e.message || e));
  }
}

// ---------------------------------------------------------------- routing & nav
function route() {
  const h = location.hash.replace(/^#\/?/, '');
  if (h.startsWith('item/')) return { name: 'item', id: h.slice(5) };
  if (h.startsWith('set/')) return { name: 'set', id: h.slice(4) };
  if (h === 'outfits') return { name: 'outfits' };
  if (h === 'considering') return { name: 'considering' };
  if (h === 'settings') return { name: 'settings' };
  return { name: 'closet' };
}
const go = (h) => { location.hash = '#/' + h; };
const now = () => new Date().toISOString();
async function op(fn, okMsg) {
  try { const r = await S.store.apply(fn); if (okMsg) toast(okMsg); return r; }
  catch (e) { if (e instanceof AuthError) onAuthLost(); else toast(e && e.message || 'Could not save', 5000); throw e; }
}
function renderTabs(active) {
  const t = (id, label, icon) => '<button class="tab' + (active === id ? ' on' : '') + '" data-go="' + id + '">' + icon + label + '</button>';
  tabbar.innerHTML = t('closet', 'Closet', ICON.closet) + t('outfits', 'Outfits', ICON.outfits) + t('considering', 'Considering', ICON.heart) + '<button class="tab add" data-add="1"><span class="plus">' + ICON.plus + '</span>Add</button>';
  tabbar.onclick = (e) => { const b = e.target.closest('button'); if (!b) return; if (b.dataset.add) openAdd(route().name === 'considering' || (route().name === 'item' && item(route().id) && item(route().id).status === 'considering') ? 'considering' : 'owned'); else go(b.dataset.go === 'closet' ? '' : b.dataset.go); };
}
function render() {
  if (!cat()) return;
  const r = route();
  if (r.name === 'item' && item(r.id)) return renderItem(item(r.id));
  if (r.name === 'set' && cat() && ST.liveSets(cat()).some((x) => x.set.id === r.id)) return renderSet(r.id);
  if (r.name === 'outfits') return renderOutfits();
  if (r.name === 'settings') return renderSettings();
  return renderCloset(r.name === 'considering' ? 'considering' : 'closet');
}

// ---------------------------------------------------------------- B-style grouped portrait closet
function catLabel(it) {
  const c = it.category;
  if (c.value) return C.CATEGORY_LABELS[c.value] || c.value;
  if (c.reason === 'close_ranking' && c.candidates && c.candidates.length === 2) return (C.CATEGORY_LABELS[c.candidates[0]] || '') + ' or ' + (C.CATEGORY_LABELS[c.candidates[1]] || '') + '?';
  if (c.reason === 'may_not_be_clothing') return 'May not be clothing';
  return 'Check type';
}
function portraitCardHtml(it) {
  const f = photoFile(it, false), cons = it.status === 'considering';
  const fitClass = it.category.value && CONTAIN_CATS.has(it.category.value) ? ' fit' : '';
  const media = f
    ? '<img class="' + fitClass.trim() + '" alt="" data-photo="thumb" data-item="' + esc(it.id) + '">'
    : '<div class="ph">Original kept in Drive</div>';
  const sizes = Z.itemSizes(it), shownSize = Array.isArray(it.sizes) ? Z.sizeText(it) : it.size;
  const sub = shownSize ? ('Size ' + shownSize) : (it.brand || catLabel(it));
  return '<button class="pcard' + (cons ? ' consider' : '') + '" data-open="' + esc(it.id) + '">' +
    '<div class="pframe">' +
    (cons ? '<span class="badge no">Not owned</span>' : '') +
    (it.category.value ? '' : '<span class="badge check">Check</span>') +
    media + '</div>' +
    '<div class="pmeta"><div class="pname">' + esc(it.name) + '</div><div class="psub' + (sizes.length > 1 ? ' multi' : '') + '">' + esc(sub) + '</div></div></button>';
}
function groupedSectionsHtml(list) {
  const groups = [];
  for (const k of CATEGORIES) {
    const items = list.filter((x) => x.category.value === k);
    if (items.length) groups.push({ key: k, label: C.CATEGORY_PLURAL[k], items });
  }
  const check = list.filter((x) => x.category.value === null);
  if (check.length) groups.push({ key: 'check', label: 'Check type', items: check });
  return groups.map((g) =>
    '<div class="section"><h2>' + esc(g.label) + '</h2><span>' + g.items.length + '</span></div>' +
    '<div class="pgrid">' + g.items.map(portraitCardHtml).join('') + '</div>'
  ).join('');
}
function ageSectionsHtml(list) {
  return C.groupByAgeThenCategory(list).map((g) =>
    '<div class="agesection"><div class="agehead"><h2>' + esc(g.label) + '</h2><span>' + g.count + '</span></div>' +
    g.categories.map((k) => '<div class="section sub"><h3>' + esc(k.label) + '</h3><span>' + k.items.length + '</span></div><div class="pgrid">' + k.items.map(portraitCardHtml).join('') + '</div>').join('') +
    '</div>'
  ).join('');
}
// Sets view: one card per set. Uses the imported set photo when there is one, otherwise a composite of the piece photos.
function setMediaHtml(set, pieces, full = false) {
  if (set.photo) return '<img class="setphoto" alt="" data-photo="set" data-set="' + esc(set.id) + '"' + (full ? ' data-full="1"' : '') + '>';
  const shown = pieces.slice(0, 4);
  return '<div class="setcomp n' + shown.length + '">' + shown.map((p) => {
    const f = photoFile(p, false);
    return f ? '<img alt="" data-photo="thumb" data-item="' + esc(p.id) + '">' : '<div class="ph"></div>';
  }).join('') + '</div>';
}
const pieceNames = (pieces) => pieces.map((p) => p.name).join(' + ');
function setCardHtml(x) {
  return '<button class="pcard setcard" data-openset="' + esc(x.set.id) + '">' +
    '<div class="pframe setframe">' + setMediaHtml(x.set, x.pieces) + '<span class="badge setbadge">' + x.pieces.length + ' pieces</span></div>' +
    '<div class="pmeta"><div class="pname">' + esc(x.set.name) + '</div><div class="psub multi">' + esc(pieceNames(x.pieces)) + '</div></div></button>';
}
function renderSet(id) {
  const c = cat(), x = ST.liveSets(c).find((y) => y.set.id === id), set = x.set, owner = ST.setOwner(set);
  if (owner !== S.who) setWho(owner);
  app.innerHTML = '<div class="view">' +
    '<div class="topnav"><button class="iconbtn" id="back" aria-label="Back">' + ICON.back + '</button><span></span></div>' +
    '<div class="photoHero sethero">' + setMediaHtml(set, x.pieces, true) + '</div>' +
    '<div class="ititle"><div class="row"><h1>' + esc(set.name) + '</h1></div>' +
    '<div class="sub">' + (owner === 'elsie' ? 'Elsie · ' : '') + 'Set · ' + x.pieces.length + ' pieces, each kept as its own item</div></div>' +
    '<div class="section"><h2>Pieces</h2><span>' + x.pieces.length + '</span></div>' +
    '<div class="plist setpieces">' + x.pieces.map((p) => {
      const f = photoFile(p, false);
      const size = Z.sizeText(p);
      return '<button class="prow setpiece" data-open="' + esc(p.id) + '">' + (f ? '<img alt="" data-photo="thumb" data-item="' + esc(p.id) + '">' : '<span></span>') +
        '<div><div class="pname">' + esc(p.name) + '</div><div class="pstat">' + esc([C.CATEGORY_LABELS[p.category.value] || 'Check type', size ? 'Size ' + size : ''].filter(Boolean).join(' · ')) + '</div></div><span class="addv">›</span></button>';
    }).join('') + '</div><div style="height:20px"></div></div>';
  renderTabs('closet');
  hydrate();
  app.onclick = (e) => {
    const t = e.target.closest('button'); if (!t) return;
    if (t.id === 'back') { S.cat = 'sets'; return history.length > 1 ? history.back() : go(''); }
    if (t.dataset.open) return go('item/' + t.dataset.open);
  };
}
function renderCloset(which) {
  const c = cat(), considering = which === 'considering', who = S.who, elsie = who === 'elsie';
  const status = considering ? 'considering' : S.seg;
  const counts = C.counts(c, status, who), all = C.counts(c, 'all', who);
  const own = C.query(c, { status: 'owned', owner: who }).length, con = C.query(c, { status: 'considering', owner: who }).length;
  if (S.cat !== 'all' && S.cat !== 'check' && S.cat !== 'sets' && !counts[S.cat]) S.cat = 'all';
  if (S.cat === 'check' && !counts.check) S.cat = 'all';
  const selectedSizes = S.sizeFilters[who] || [];
  const list = C.query(c, { status, category: S.cat, text: S.search, owner: who, sizes: selectedSizes });
  const sizeOptions = Z.availableSizeFilters(C.query(c, { status, owner: who }), who, selectedSizes);
  const sizeChips = '<div class="chips sizechips" role="group" aria-label="' + (elsie ? 'Filter by age or size' : 'Filter by size') + '"><span class="sizefilter-label">Size</span>' +
    '<button class="chip' + (!selectedSizes.length ? ' on' : '') + '" data-sizeall="1" aria-pressed="' + (!selectedSizes.length) + '">All</button>' +
    sizeOptions.map((o) => { const on = selectedSizes.includes(o.key); return '<button class="chip' + (on ? ' on' : '') + '" data-sizefilter="' + esc(o.key) + '" aria-pressed="' + on + '">' + esc(o.label) + ' <b>' + o.count + '</b></button>'; }).join('') +
    '</div>';
  const chipScroll = $$('.chips', app).map((el) => el.scrollLeft);
  const sets = considering ? [] : ST.liveSets(c, who);
  if (S.cat === 'sets' && (considering || !sets.length)) S.cat = 'all';
  const showSets = S.cat === 'sets';
  const chips = ['<button class="chip' + (S.cat === 'all' ? ' on' : '') + '" data-cat="all">All <b>' + counts.all + '</b></button>']
    .concat(sets.length ? ['<button class="chip' + (showSets ? ' on' : '') + '" data-cat="sets">Sets <b>' + sets.length + '</b></button>'] : [])
    .concat(counts.check ? ['<button class="chip warnchip' + (S.cat === 'check' ? ' on' : '') + '" data-cat="check">Check type <b>' + counts.check + '</b></button>'] : [])
    .concat(CATEGORIES.filter((k) => counts[k]).map((k) => '<button class="chip' + (S.cat === k ? ' on' : '') + '" data-cat="' + k + '">' + C.CATEGORY_PLURAL[k] + ' <b>' + counts[k] + '</b></button>'));
  const emptyMsg = !all.all ? (elsie ? '<div class="empty"><h3>Elsie’s closet is empty</h3>Tap <b>Add</b> to add photos of Elsie’s clothes, or use Settings → <b>Import items…</b> with a bundle marked for Elsie.</div>' : '<div class="empty"><h3>Your closet is empty</h3>Tap <b>Add</b> and choose photos of your clothes — original photos are kept intact and sorted by category.</div>')
    : considering && !con ? '<div class="empty"><h3>Nothing here yet</h3>Add pieces you’re thinking about buying. They stay separate from what you own and are marked “Not owned” in outfits.</div>'
    : !list.length ? '<div class="empty">No pieces match.</div>' : '';
  const shownSets = showSets ? sets.filter((x) => !selectedSizes.length || x.pieces.some((p) => Z.matchesSizeFilter(p, who, selectedSizes)))
    .filter((x) => !S.search.trim() || (x.set.name + ' ' + pieceNames(x.pieces)).toLowerCase().includes(S.search.trim().toLowerCase())) : [];
  const bodyHtml = showSets ? (shownSets.length
      ? '<div class="section"><h2>Sets</h2><span>' + shownSets.length + '</span></div><div class="pgrid">' + shownSets.map(setCardHtml).join('') + '</div>'
      : '<div class="empty">No sets match.</div>')
    : !list.length ? emptyMsg
    : S.cat === 'all' ? (elsie ? ageSectionsHtml(list) : groupedSectionsHtml(list))
    : '<div class="section"><h2>' + esc(S.cat === 'check' ? 'Check type' : C.CATEGORY_PLURAL[S.cat]) + '</h2><span>' + list.length + '</span></div><div class="pgrid">' + list.map(portraitCardHtml).join('') + '</div>';
  app.innerHTML = '<div class="view">' +
    (S.store && S.store.isBlocked && S.store.isBlocked() ? '<div class="banner"><span>Google Drive returned an empty closet, so this device is showing your saved copy. Saving is paused until your Drive folder is checked.</span></div>' : '') +
    '<div class="hdr"><div><h1>' + (elsie ? 'Elsie' + (considering ? ' · Considering' : '') : considering ? 'Considering' : 'Closet') + '</h1>' +
    '<div class="sub">' + (considering ? con + ' piece' + (con === 1 ? '' : 's') + ' not owned yet' : own + ' piece' + (own === 1 ? '' : 's') + (con ? ' · ' + con + ' considering' : '')) + '</div></div>' +
    '<div style="display:flex;gap:8px"><button class="iconbtn" id="srch" aria-label="Search">' + ICON.search + '</button><button class="iconbtn" id="gear" aria-label="Settings">' + ICON.gear + '</button></div></div>' +
    whoSwitchHtml() +
    (S.showSearch ? '<div class="search"><input id="q" type="search" placeholder="Search name, brand, size, notes…" value="' + esc(S.search) + '"><button class="iconbtn" id="qclr" aria-label="Clear">' + ICON.close + '</button></div>' : '') +
    (!considering && con ? '<div class="seg"><button data-seg="all" class="' + (S.seg === 'all' ? 'on' : '') + '">All</button><button data-seg="owned" class="' + (S.seg === 'owned' ? 'on' : '') + '">Owned</button><button data-seg="considering" class="' + (S.seg === 'considering' ? 'on' : '') + '">Considering</button></div>' : '') +
    (counts.all ? '<div class="chips categorychips">' + chips.join('') + '</div>' + sizeChips : '') +
    bodyHtml + '</div>';
  renderTabs(considering ? 'considering' : 'closet');
  if (S.renderedWho === who) $$('.chips', app).forEach((el, i) => { if (chipScroll[i]) el.scrollLeft = chipScroll[i]; });
  S.renderedWho = who;
  hydrate();
  app.onclick = (e) => {
    const t = e.target.closest('button'); if (!t) return;
    if (t.dataset.open) return go('item/' + t.dataset.open);
    if (t.dataset.openset) return go('set/' + t.dataset.openset);
    if (t.dataset.who) { setWho(t.dataset.who); return render(); }
    if (t.dataset.seg) { S.seg = t.dataset.seg; return render(); }
    if (t.dataset.cat) { S.cat = t.dataset.cat; return render(); }
    if (t.dataset.sizeall) { setSizeFilter(who, []); return render(); }
    if (t.dataset.sizefilter != null) {
      const k = t.dataset.sizefilter, cur = S.sizeFilters[who] || [];
      setSizeFilter(who, cur.includes(k) ? cur.filter((x) => x !== k) : cur.concat(k));
      return render();
    }
    if (t.id === 'srch') { S.showSearch = !S.showSearch; if (!S.showSearch) S.search = ''; render(); const q = $('#q'); if (q) q.focus(); return; }
    if (t.id === 'qclr') { S.search = ''; S.showSearch = false; return render(); }
    if (t.id === 'gear') return go('settings');
  };
  const q = $('#q'); if (q) q.oninput = () => { S.search = q.value; render(); const nq = $('#q'); if (nq) { nq.focus(); nq.setSelectionRange(nq.value.length, nq.value.length); } };
}

// ---------------------------------------------------------------- item view (original photo)
function renderItem(it) {
  const c = it.category, cons = it.status === 'considering';
  const unconf = Array.isArray(it.unconfirmed) && it.unconfirmed.length ? '<div class="sub unconf">Unconfirmed: ' + esc(it.unconfirmed.join(', ')) + '</div>' : '';
  const inset = ST.setsForItem(cat(), it.id);
  const f = photoFile(it, true);
  const media = f
    ? '<img alt="" data-photo="full" data-item="' + esc(it.id) + '">'
    : '<div class="ph">This photo format can’t be shown on this device. Original kept in Drive.</div>';
  const catState = c.value
    ? (c.source === 'user' ? 'Set by you' : 'Suggested automatically · tap any category to change')
    : (c.reason === 'close_ranking' && c.candidates && c.candidates.length === 2 ? 'Could be ' + C.CATEGORY_LABELS[c.candidates[0]] + ' or ' + C.CATEGORY_LABELS[c.candidates[1]] + ' — tap one to confirm'
      : c.reason === 'may_not_be_clothing' ? 'May not be clothing — choose a category if it is'
      : 'Type not checked yet — choose a category');
  app.innerHTML = '<div class="view">' +
    '<div class="topnav"><button class="iconbtn" id="back" aria-label="Back">' + ICON.back + '</button><button class="iconbtn" id="more" aria-label="More">' + ICON.more + '</button></div>' +
    '<div class="photoHero">' + media + '</div>' +
    '<div class="ititle"><div class="row"><input class="title-edit" id="iname" value="' + esc(it.name) + '" maxlength="80" aria-label="Item name"></div>' +
    '<div class="sub">' + (C.ownerOf(it) === 'elsie' ? 'Elsie · ' : '') + (cons ? '<span class="pill">Not owned · Considering</span> ' : 'Owned · ') + 'Added ' + esc(fmtDate(it.createdAt)) + '</div>' + unconf + '</div>' +
    '<div class="panel"><div class="cathead"><span>Category</span><em>' + esc(catState) + '</em></div><div class="catgrid">' +
    CATEGORIES.map((k) => '<button data-setcat="' + k + '" class="' + (c.value === k ? 'on' : c.candidates && c.candidates.includes(k) ? 'cand' : '') + '">' + C.CATEGORY_LABELS[k] + '</button>').join('') +
    '</div></div>' +
    '<div class="panel"><div class="kv"><span>Status</span><div class="seg" style="margin:0;width:210px"><button data-st="owned" class="' + (!cons ? 'on' : '') + '">Owned</button><button data-st="considering" class="' + (cons ? 'on' : '') + '">Considering</button></div></div>' +
    (it.files.original ? '<button class="kv" id="orig" style="width:100%;text-align:left"><span>Original photo</span><span class="addv">View full size ›</span></button>' : '') +
    '</div>' +
    (inset.length ? '<div class="panel">' + inset.map((st) => '<button class="kv" data-openset="' + esc(st.id) + '" style="width:100%;text-align:left"><span>Part of set</span><span class="addv">' + esc(st.name) + ' ›</span></button>').join('') + '</div>' : '') +
    '<div class="cta"><button class="btn dark" id="tryo">Try in an outfit</button></div>' +
    '<div class="panel">' +
    ['brand', 'size', 'fabric'].map((k) => k === 'size'
      ? '<button class="kv sizedetail" id="editsizes"><span>Size</span><span class="sizevalues' + (Z.sizeText(it) ? '' : ' empty') + '">' + esc(Z.sizeText(it) || 'Add') + '</span><span aria-hidden="true">›</span></button>'
      : '<label class="kv"><span>' + k[0].toUpperCase() + k.slice(1) + '</span><input data-f="' + k + '" value="' + esc(it[k]) + '" placeholder="Add" maxlength="' + (k === 'brand' ? 80 : 120) + '"></label>').join('') +
    '<div class="kv" style="flex-direction:column;align-items:stretch;gap:6px"><span>Notes</span><textarea data-f="notes" rows="2" placeholder="Color, care, fit, where it’s from…" maxlength="2000">' + esc(it.notes) + '</textarea></div>' +
    '</div><div style="height:20px"></div></div>';
  if (C.ownerOf(it) !== S.who) setWho(C.ownerOf(it));
  renderTabs(cons ? 'considering' : 'closet');
  hydrate();
  app.onclick = async (e) => {
    const t = e.target.closest('button'); if (!t) return;
    if (t.id === 'back') return history.length > 1 ? history.back() : go(cons ? 'considering' : '');
    if (t.id === 'orig') return viewOriginal(it);
    if (t.id === 'more') return moreSheet(it);
    if (t.dataset.openset) return go('set/' + t.dataset.openset);
    if (t.id === 'editsizes') return sizeSheet(item(it.id) || it);
    if (t.id === 'tryo') { startDraftWith(it); return go('outfits'); }
    if (t.dataset.setcat) return op((cc) => C.editItem(cc, it.id, { category: t.dataset.setcat }, now()), 'Saved as ' + C.CATEGORY_LABELS[t.dataset.setcat]).catch(() => {});
    if (t.dataset.st && t.dataset.st !== it.status) return op((cc) => C.setStatus(cc, it.id, t.dataset.st, now()), t.dataset.st === 'owned' ? 'Moved to Owned' : 'Moved to Considering').catch(() => {});
  };
  const saveText = async (el, key) => { const v = el.value.trim(); if (v === it[key]) return; await op((cc) => C.editItem(cc, it.id, { [key]: v }, now())).catch(() => {}); };
  $('#iname').onchange = (e) => saveText(e.target, 'name');
  $$('[data-f]').forEach((el) => { el.onchange = () => saveText(el, el.dataset.f); });
}
function sizeSheet(it) {
  const owner = C.ownerOf(it), initial = Z.itemSizes(it);
  let draft = initial.slice();
  const groups = Z.sizeChoices(owner);
  // Existing uncommon sizes always appear as their own chips.
  const custom = initial.filter((v) => !groups.some((g) => g.sizes.some((x) => Z.sizeKey(x) === Z.sizeKey(v))));
  const has = (v) => draft.some((x) => Z.sizeKey(x) === Z.sizeKey(v));
  const sh = sheet('<h2>Sizes</h2><p>Choose one or more sizes. Save applies your changes.</p>' +
    '<div class="sizeeditor"><div id="sizesummary" aria-live="polite"></div><div class="sizegroup" id="sizecustomgroup"></div>' +
    groups.map((g, gi) => '<div class="sizegroup"><div class="sizegroup-label">' + esc(g.label) + '</div><div class="sizeoptions" data-sizegroup="' + gi + '"></div></div>').join('') +
    '<div class="sizeadd"><input id="sizecustom" aria-label="Add another size" placeholder="Add another size" maxlength="' + Z.MAX_SIZE_LENGTH + '" enterkeyhint="done"><button type="button" class="btn light small" id="sizeadd">Add</button></div>' +
    '<div class="sizeerror" id="sizeerror" role="alert"></div>' +
    '<div class="sizeactions"><button type="button" class="btn light" id="sizecancel">Cancel</button><button type="button" class="btn dark" id="sizesave">Save sizes</button></div></div>');
  const el = sh.el;
  const chip = (v) => '<button type="button" class="chip' + (has(v) ? ' on' : '') + '" data-picksize="' + esc(v) + '" aria-pressed="' + has(v) + '">' + esc(v) + '</button>';
  const error = (msg) => { $('#sizeerror', el).textContent = msg || ''; };
  function draw() {
    $('#sizesummary', el).innerHTML = '<span>Selected</span><strong>' + esc(draft.join(Z.SIZE_SEP) || 'No size selected') + '</strong>';
    $('#sizecustomgroup', el).innerHTML = custom.length ? '<div class="sizegroup-label">Other sizes</div><div class="sizeoptions">' + custom.map(chip).join('') + '</div>' : '';
    $$('[data-sizegroup]', el).forEach((g) => { g.innerHTML = groups[Number(g.dataset.sizegroup)].sizes.map(chip).join(''); });
  }
  function addCustom() {
    const input = $('#sizecustom', el), v = input.value.trim();
    if (!v) return true;
    if (v.length > Z.MAX_SIZE_LENGTH) { error('Each size can be up to ' + Z.MAX_SIZE_LENGTH + ' characters.'); return false; }
    if (!has(v)) {
      if (draft.length >= Z.MAX_SIZES) { error('Choose up to ' + Z.MAX_SIZES + ' sizes.'); return false; }
      const known = groups.flatMap((g) => g.sizes).concat(custom).find((x) => Z.sizeKey(x) === Z.sizeKey(v));
      if (!known) custom.push(v);
      draft.push(known || v);
    }
    input.value = ''; error(''); draw(); return true;
  }
  let saving = false;
  el.addEventListener('click', async (e) => {
    const b = e.target.closest('button'); if (!b || saving) return;
    if (b.dataset.picksize != null) {
      const v = b.dataset.picksize;
      if (has(v)) draft = draft.filter((x) => Z.sizeKey(x) !== Z.sizeKey(v));
      else if (draft.length >= Z.MAX_SIZES) return error('Choose up to ' + Z.MAX_SIZES + ' sizes.');
      else draft.push(v);
      error(''); return draw();
    }
    if (b.id === 'sizeadd') return addCustom();
    if (b.id === 'sizecancel') return sh.close();
    if (b.id === 'sizesave') {
      if (!addCustom()) return;
      if (JSON.stringify(draft) === JSON.stringify(initial)) return sh.close();
      saving = true; sh.scrim.dataset.busy = '1';
      $$('button,input', el).forEach((x) => { x.disabled = true; });
      const values = draft.slice();
      try {
        await op((cc) => C.editItem(cc, it.id, { sizes: values }, now()), 'Sizes saved');
        sh.close();
      } catch (err) {
        saving = false; delete sh.scrim.dataset.busy;
        $$('button,input', el).forEach((x) => { x.disabled = false; });
        error(err && err.message || 'Could not save');
      }
    }
  });
  $('#sizecustom', el).addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); if (!saving) addCustom(); } });
  draw();
}
function moreSheet(it) {
  const canRe = it.category.source !== 'user';
  const s = sheet('<h2>' + esc(it.name) + '</h2><div class="plist">' +
    (canRe ? '<button class="btn light" data-a="re">Recognize type again</button>' : '') +
    '<button class="btn light" data-a="rm" style="color:#A2442F">Remove from closet</button></div><p>Remove never deletes: files move to the “Removed” folder in Drive, and you can restore from Settings.</p>');
  s.el.onclick = async (e) => {
    const b = e.target.closest('[data-a]'); if (!b) return; s.close();
    if (b.dataset.a === 're') reprocessType(it);
    if (b.dataset.a === 'rm') removeItem(it);
  };
}
async function viewOriginal(it) {
  const m = document.createElement('div'); m.className = 'modal';
  const o = it.files.original;
  m.innerHTML = '<div class="mtop"><span>' + esc(o.name) + ' · ' + fmtMB(o.size) + '</span><button class="iconbtn" aria-label="Close">' + ICON.close + '</button></div><div class="mbody"><div class="spinner"></div></div><div class="mfoot">Unchanged original in Drive › ' + (MODE === 'test' ? 'Closet (app) TEST' : 'Closet (app)') + ' › Originals. Verified by ' + (o.verifiedBy === 'size_only' ? 'size' : o.verifiedBy.toUpperCase()) + ' when saved.</div>';
  document.body.appendChild(m); m.querySelector('button').onclick = () => m.remove();
  const body = m.querySelector('.mbody');
  try {
    const b = await S.drive.download(o.id); const u = URL.createObjectURL(b); const img = new Image();
    img.onload = () => { body.innerHTML = ''; body.appendChild(img); };
    img.onerror = async () => { URL.revokeObjectURL(u); if (it.files.display) { const du = await urlFor(it.files.display); body.innerHTML = '<img alt="" src="' + esc(du) + '">'; m.querySelector('.mfoot').insertAdjacentHTML('afterbegin', 'This device can’t display the original format, so the downsized copy is shown. '); } else body.textContent = 'This device can’t display this photo format.'; };
    img.src = u; m.addEventListener('remove', () => URL.revokeObjectURL(u));
  } catch (e) { body.textContent = 'Could not load: ' + (e && e.message || e); if (e instanceof AuthError) onAuthLost(); }
}
async function moveFiles(it, toRemoved) {
  for (const [role, f] of Object.entries(it.files)) {
    const home = S.layout[ROLE_FOLDER[role]];
    await S.drive.move(f.id, toRemoved ? S.layout.removed : home, toRemoved ? home : S.layout.removed);
  }
}
async function removeItem(it) {
  if (!confirm('Remove “' + it.name + '” from your closet?\n\nNothing is deleted: its photos move to the “Removed” folder in Drive, and you can restore it in Settings.')) return;
  try { await moveFiles(it, true); await op((cc) => C.markRemoved(cc, it.id, now()), 'Removed — restore any time in Settings'); go(it.status === 'considering' ? 'considering' : ''); }
  catch (e) { if (!(e instanceof AuthError)) toast('Not removed: ' + (e && e.message || e), 5000); else onAuthLost(); }
}
async function restoreItem(it) {
  try { await S.store.apply((cc) => C.restoreItem(cc, it.id, now())); await moveFiles(it, false); toast('Restored'); render(); }
  catch (e) { toast('Not restored: ' + (e && e.message || e), 5000); }
}

function busySheet(title, text) {
  const s = sheet('<h2>' + esc(title) + '</h2><p id="bs">' + esc(text) + '</p><div class="bar"><i id="bsbar"></i></div><p style="font-size:12px;color:var(--ink3)">Keep the app open.</p>', { dismissable: false });
  return { set: (t, frac) => { $('#bs', s.el).textContent = t; if (frac != null) $('#bsbar', s.el).style.width = Math.round(frac * 100) + '%'; }, close: s.close };
}
const progressText = (label) => (got, total) => `Downloading ${label} (one time): ${fmtMB(got)} of ${fmtMB(total)}`;
async function reprocessType(it) {
  const b = busySheet('Recognizing clothing type', 'Preparing…');
  try {
    const ml = await lazyML();
    b.set('Loading recognizer…', 0.1);
    await ml.load((g, t) => b.set(progressText('recognizer')(g, t), g / t));
    b.set('Recognizing type…', 0.7);
    const disp = await blobFor(it.files.display || it.files.original);
    const analysis = await ml.classify(disp);
    await op((cc) => C.setAnalysis(cc, it.id, analysis, null, now()));
    await ml.release();
    b.close(); toast('Done');
  } catch (e) { b.close(); if (e instanceof AuthError) onAuthLost(); else toast('Could not recognize: ' + (e && e.message || e), 6000); }
}

// ---------------------------------------------------------------- add photos (original photos, no cutouts)
function openAdd(defaultStatus) {
  if (S.busy) return toast('Already adding photos…');
  const owner = S.who;
  let status = defaultStatus === 'considering' ? 'considering' : 'owned';
  const s = sheet('<h2>Add clothes' + (owner === 'elsie' ? ' · Elsie' : '') + '</h2><p>Original photos are kept intact (no cutouts) and sorted by category.</p>' +
    '<div class="seg" id="dest"><button data-s="owned">Owned</button><button data-s="considering">Considering</button></div>' +
    '<p id="destnote" style="font-size:12.5px;margin-top:8px"></p>' +
    '<input id="pick" type="file" accept="image/*" multiple class="hidden">' +
    '<div class="plist" style="margin-top:16px"><button class="btn dark" id="go">Choose photos</button></div>');
  const paint = () => { $$('#dest button', s.el).forEach((b) => b.classList.toggle('on', b.dataset.s === status)); $('#destnote', s.el).textContent = status === 'considering' ? 'Considering = not owned yet. Kept separate and marked “Not owned”.' : 'Owned = already in your closet.'; };
  paint();
  s.el.onclick = (e) => { const b = e.target.closest('button'); if (!b) return; if (b.dataset.s) { status = b.dataset.s; paint(); } if (b.id === 'go') $('#pick', s.el).click(); };
  const input = $('#pick', s.el);
  input.onchange = () => { const files = Array.from(input.files || []); if (!files.length) return; s.close(); runImport(files, status, owner); };
}
async function runImport(files, status, owner = 'romy') {
  S.busy = true;
  const s = sheet('<h2>Adding ' + files.length + ' photo' + (files.length === 1 ? '' : 's') + '</h2><p id="itop">Starting…</p><div class="bar"><i id="ibar"></i></div><div class="plist" id="ilist">' +
    files.map((f, i) => '<div class="prow" data-i="' + i + '"><div><div class="pname">' + esc(f.name || 'Photo ' + (i + 1)) + '</div><div class="pstat">Waiting · ' + fmtMB(f.size) + '</div></div></div>').join('') + '</div><p style="font-size:12px;color:var(--ink3)">Keep the app open until this finishes.</p><div class="plist hidden" id="idone"><button class="btn dark">Done</button></div>', { dismissable: false });
  const setRow = (i, txt) => { const el = $('.prow[data-i="' + i + '"] .pstat', s.el); if (el) el.textContent = txt; };
  const setTop = (txt, frac) => { $('#itop', s.el).textContent = txt; if (frac != null) $('#ibar', s.el).style.width = Math.round(frac * 100) + '%'; };
  let done = 0;
  const deps = {
    drive: S.drive, layout: S.layout, store: S.store, mode: MODE, pending: db.kv, now, uuid, sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    sha256: async (f) => sha256Hex(await f.arrayBuffer()), md5: async (f) => md5Hex(await f.arrayBuffer()),
    prepare: (f) => Prep.prepare(f), photoThumb: (b) => Prep.photoThumb(b),
    classify: async (b) => { const m = await lazyML(); await m.load((g, t) => setTop(progressText('clothing recognizer')(g, t), g / t)); return await m.classify(b); },
    releaseClassifier: async () => { if (ML) await ML.release().catch(() => {}); },
    cutout: null,
    onStatus: (i, txt) => { setRow(i, txt); setTop('Photo ' + (i + 1) + ' of ' + files.length + ' · ' + txt, Math.min(0.95, (done + 0.3) / files.length)); },
    onItem: () => { done++; setTop('Saved ' + done + ' of ' + files.length, done / files.length); }
  };
  let out;
  try { out = await createImportQueue(deps).run(files, status, { owner }); }
  catch (e) { out = { results: files.map((f, i) => ({ name: f.name, index: i, outcome: 'failed', message: String(e && e.message || e) })), stopped: null }; }
  const res = out.results;
  for (const r of res) {
    const msg = r.outcome === 'added' ? 'Added' + (r.review ? ' · check type' : '') + (r.unreadable ? ' · can’t be shown on this device' : '') : r.outcome === 'duplicate' ? r.message : (r.message || r.outcome);
    setRow(r.index, msg);
  }
  const added = res.filter((r) => r.outcome === 'added').length, review = res.filter((r) => r.outcome === 'added' && r.review).length, dup = res.filter((r) => r.outcome === 'duplicate').length, bad = res.filter((r) => r.outcome === 'failed' || r.outcome === 'skipped').length;
  setTop([added + ' added', review ? review + ' to check' : '', dup ? dup + ' already in closet' : '', bad ? bad + ' not saved' : ''].filter(Boolean).join(' · ') + (out.stopped === 'auth' ? ' — sign in again, then add the rest (they resume).' : ''), 1);
  $('#idone', s.el).classList.remove('hidden'); S.busy = false;
  $('#idone button', s.el).onclick = () => { s.close(); go(status === 'considering' ? 'considering' : ''); if (out.stopped === 'auth') onAuthLost(); };
}

// ---------------------------------------------------------------- D-style side-by-side outfits
// One unsaved outfit draft per person. Romy keeps the original key 'closet.draft.<mode>'.
const draftKey = (w) => 'closet.draft.' + MODE + (w === 'elsie' ? '.elsie' : '');
const DRAFTS = { romy: null, elsie: null };
function loadDrafts() { for (const w of ['romy', 'elsie']) { try { DRAFTS[w] = JSON.parse(localStorage.getItem(draftKey(w)) || 'null'); } catch (e) { DRAFTS[w] = null; } } S.draft = DRAFTS[S.who]; }
const saveDraft = () => { DRAFTS[S.who] = S.draft; localStorage.setItem(draftKey(S.who), JSON.stringify(S.draft)); };
function newDraft() { S.draft = { id: uuid(), name: 'New outfit', occasion: '', pieces: [], saved: false }; saveDraft(); }
function layoutPiecesSideBySide(itemIds) {
  const n = Math.max(1, itemIds.length);
  const w = Math.min(0.45, Math.max(0.18, +(0.88 / n).toFixed(4)));
  return itemIds.map((itemId, i) => ({
    itemId,
    x: +((i + 0.5) / n).toFixed(4),
    y: 0.5,
    w,
    rot: 0,
    z: i + 1
  }));
}
function startDraftWith(it) {
  setWho(C.ownerOf(it)); S.draft = DRAFTS[S.who];
  if (!S.draft) newDraft();
  if (!S.draft.pieces.some((p) => p.itemId === it.id)) {
    const ids = S.draft.pieces.map((p) => p.itemId).concat([it.id]);
    S.draft.pieces = layoutPiecesSideBySide(ids);
    saveDraft();
  }
}
function outfitSubtitle(c, o) {
  const cats = o.pieces.map((p) => c.items.find((x) => x.id === p.itemId)).filter((x) => x && !x.removed)
    .map((x) => (x.category.value ? C.CATEGORY_LABELS[x.category.value] : 'Piece'));
  const parts = [];
  if (cats.length) parts.push(cats.join(' + '));
  if (o.occasion) parts.push(o.occasion);
  const sm = C.outfitSummary(c, o);
  if (sm.notOwned) parts.push(sm.notOwned + ' not owned');
  return parts.join(' · ');
}
function sideBySideRowHtml(pieces, removable) {
  const items = pieces.map((p) => item(p.itemId)).filter((x) => x && !x.removed);
  if (!items.length) return '<div class="oempty">Tap pieces below to see them side by side</div>';
  const nClass = items.length <= 4 ? 'n' + items.length : 'nm';
  return '<div class="orow ' + nClass + '">' + items.map((it) =>
    '<div class="opiece">' +
    '<div class="oframe"><img alt="" data-photo="thumb" data-item="' + esc(it.id) + '">' +
    (removable ? '<button class="orm" data-rmp="' + esc(it.id) + '" aria-label="Remove piece">×</button>' : '') +
    '</div>' +
    '<div class="onm">' + esc(it.name) + '</div>' +
    '<div class="ocat">' + esc(catLabel(it)) + '</div>' +
    '</div>'
  ).join('') + '</div>';
}
function renderOutfits() {
  const c = cat(), who = S.who;
  S.draft = DRAFTS[who];
  if (S.draft && S.draft.pieces.some((p) => { const x = item(p.itemId); return x && C.ownerOf(x) !== who; })) S.draft = null;
  if (!S.draft) newDraft();
  const d = S.draft, live = C.liveOwnedBy(c, who);
  const validIds = d.pieces.map((p) => p.itemId).filter((id) => live.some((x) => x.id === id));
  d.pieces = layoutPiecesSideBySide(validIds);
  const saved = C.outfitsOwnedBy(c, who).sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1));
  const existing = c.outfits.find((o) => o.id === d.id && !o.removed);
  const dirty = !existing || existing.name !== d.name || existing.occasion !== d.occasion ||
    JSON.stringify(existing.pieces.map((p) => p.itemId)) !== JSON.stringify(validIds);
  const OCC = ['Dinner', 'Trip', 'Weekend', 'Work', 'Event', 'Everyday'];
  const counts = C.counts(c, 'all', who);
  if (S.outfitCat !== 'all' && !counts[S.outfitCat]) S.outfitCat = 'all';
  const pickList = live
    .filter((it) => S.outfitCat === 'all' || it.category.value === S.outfitCat)
    .sort((a, b) => {
      const ia = CATEGORIES.indexOf(a.category.value), ib = CATEGORIES.indexOf(b.category.value);
      return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
    });
  const pickChips = ['<button class="chip' + (S.outfitCat === 'all' ? ' on' : '') + '" data-ocat="all">All <b>' + live.length + '</b></button>']
    .concat(CATEGORIES.filter((k) => counts[k]).map((k) => '<button class="chip' + (S.outfitCat === k ? ' on' : '') + '" data-ocat="' + k + '">' + C.CATEGORY_PLURAL[k] + ' <b>' + counts[k] + '</b></button>'));

  app.innerHTML = '<div class="view">' +
    '<div class="hdr"><div><h1>' + (who === 'elsie' ? 'Elsie · Outfits' : 'Outfits') + '</h1><div class="sub">Pick pieces side by side and save outfits</div></div>' +
    (d.pieces.length ? '<button class="btn light small" id="onew">New</button>' : '') + '</div>' +
    whoSwitchHtml() +
    // Active D-style outfit builder card
    '<div class="ocard active">' +
    '<div class="ocard-top"><div style="min-width:0;flex:1"><button class="ocard-title" id="oname" style="text-align:left">' + esc(d.name) + ' ' + ICON.penTitle + '</button>' +
    '<div class="ocard-sub">' + esc(d.pieces.length ? outfitSubtitle(c, d) : 'Choose 2 or more pieces below') + '</div></div>' +
    '<button class="btn dark small" id="osave" ' + (dirty && d.pieces.length ? '' : 'disabled') + '>' + (dirty ? 'Save' : 'Saved') + '</button></div>' +
    '<div class="occ" style="padding:10px 0 0">' + OCC.map((o) => '<button class="chip' + (d.occasion === o ? ' on' : '') + '" data-occ="' + o + '">' + o + '</button>').join('') +
    (d.occasion && !OCC.includes(d.occasion) ? '<button class="chip on" data-occ="' + esc(d.occasion) + '">' + esc(d.occasion) + '</button>' : '') +
    '<button class="chip" data-occ="__other">Other…</button></div>' +
    sideBySideRowHtml(d.pieces, true) +
    (existing ? '<div style="display:flex;gap:8px;margin-top:14px"><button class="btn light small" id="ocopy" style="flex:1">Save as copy</button><button class="btn light small" id="odel" style="color:#A2442F">Remove</button></div>' : '') +
    '</div>' +
    // Pick pieces
    '<div class="section"><h2>Pick pieces</h2><span>' + pickList.length + '</span></div>' +
    (live.length ? '<div class="chips" style="padding-top:2px">' + pickChips.join('') + '</div><div class="pickgrid">' + pickList.map((it) => {
      const on = validIds.includes(it.id);
      const fit = it.category.value && CONTAIN_CATS.has(it.category.value) ? ' fit' : '';
      return '<button class="pick' + (on ? ' on' : '') + (it.status === 'considering' ? ' c' : '') + '" data-toggle="' + esc(it.id) + '">' +
        '<div class="pick-frame"><img class="' + fit.trim() + '" alt="" data-photo="thumb" data-item="' + esc(it.id) + '">' + (on ? '<span class="ptick">✓</span>' : '') + '</div>' +
        '<div class="plbl">' + esc(it.name) + '</div></button>';
    }).join('') + '</div>' : '<div class="hint">Add clothes first, then build outfits here.</div>') +
    // Saved outfits as D-style cards
    '<div class="section"><h2>Saved outfits</h2><span>' + saved.length + '</span></div>' +
    (saved.length ? saved.map((o) =>
      '<div class="ocard' + (o.id === d.id ? ' active' : '') + '" data-loadcard="' + esc(o.id) + '">' +
      '<div class="ocard-top"><div style="min-width:0;flex:1"><div class="ocard-title">' + esc(o.name) + '</div>' +
      '<div class="ocard-sub">' + esc(outfitSubtitle(c, o)) + '</div></div>' +
      '<button class="btn light small" data-load="' + esc(o.id) + '">Edit</button></div>' +
      sideBySideRowHtml(o.pieces, false) + '</div>'
    ).join('') : '<div class="hint">Saved outfits for dinners, trips and everyday wear appear here.</div>') +
    '<div style="height:20px"></div></div>';

  renderTabs('outfits');
  hydrate();
  app.onclick = async (e) => {
    const t = e.target.closest('button'); if (!t) return;
    if (t.dataset.who) { setWho(t.dataset.who); return render(); }
    if (t.dataset.ocat) { S.outfitCat = t.dataset.ocat; return render(); }
    if (t.dataset.toggle) {
      const id = t.dataset.toggle;
      const ids = validIds.includes(id) ? validIds.filter((x) => x !== id) : validIds.concat([id]);
      d.pieces = layoutPiecesSideBySide(ids); saveDraft(); return render();
    }
    if (t.dataset.rmp) {
      d.pieces = layoutPiecesSideBySide(validIds.filter((x) => x !== t.dataset.rmp)); saveDraft(); return render();
    }
    if (t.dataset.occ) {
      if (t.dataset.occ === '__other') { const v = prompt('Occasion or trip (e.g. “Paris, May”):', d.occasion || ''); if (v === null) return; d.occasion = v.trim().slice(0, 60); }
      else d.occasion = d.occasion === t.dataset.occ ? '' : t.dataset.occ;
      saveDraft(); return render();
    }
    if (t.id === 'oname') { const v = prompt('Outfit name:', d.name); if (v && v.trim()) { d.name = v.trim().slice(0, 80); saveDraft(); render(); } return; }
    if (t.id === 'osave') {
      t.disabled = true;
      await op((cc) => C.upsertOutfit(cc, { id: d.id, name: d.name, occasion: d.occasion, pieces: d.pieces, owner: who }, now()), 'Outfit saved').catch(() => {});
      d.saved = true; saveDraft(); return render();
    }
    if (t.id === 'onew') {
      if (dirty && d.pieces.length && !confirm('Start a new outfit? Unsaved changes to this one will be lost.')) return;
      newDraft(); return render();
    }
    if (t.id === 'ocopy') { S.draft = { ...d, id: uuid(), name: d.name + ' (copy)', saved: false }; saveDraft(); return render(); }
    if (t.dataset.load) {
      if (dirty && d.pieces.length && t.dataset.load !== d.id && !confirm('Open this outfit? Unsaved changes will be lost.')) return;
      const o = c.outfits.find((x) => x.id === t.dataset.load);
      if (o) { S.draft = { id: o.id, name: o.name, occasion: o.occasion, pieces: o.pieces.map((p) => ({ ...p })), saved: true }; saveDraft(); window.scrollTo(0, 0); render(); }
      return;
    }
    if (t.id === 'odel') {
      if (!confirm('Remove outfit “' + d.name + '”? (The clothes stay in your closet.)')) return;
      await op((cc) => C.removeOutfit(cc, d.id, now()), 'Outfit removed').catch(() => {});
      newDraft(); return render();
    }
  };
}

// ---------------------------------------------------------------- settings + bundle import
async function importBundleFiles(list) {
  if (S.busy) return toast('Still saving…');
  const files = Array.from(list || []);
  const jsonFile = files.find((f) => /\.json$/i.test(f.name) || f.type === 'application/json');
  if (!jsonFile) return toast('Select bundle.json together with its photo files.', 6000);
  const byName = new Map(files.map((f) => [f.name, f]));
  S.busy = true;
  const b = busySheet('Importing items', 'Reading bundle.json…');
  try {
    const bundle = JSON.parse(await jsonFile.text());
    if (bundle && bundle.schema === ST.SETS_SCHEMA) {
      const runSets = ST.createSetsImport({
        drive: S.drive, layout: S.layout, store: S.store, mode: MODE, now, uuid,
        sha256: async (f) => sha256Hex(await f.arrayBuffer()),
        photoThumb: (blob) => Prep.photoThumb(blob),
      });
      const res = await runSets(bundle, async (name) => byName.get(name), (txt, frac) => b.set(txt, frac));
      b.close();
      const parts = [res.added.length + ' set' + (res.added.length === 1 ? '' : 's') + ' added'];
      if (res.skipped.length) parts.push(res.skipped.length + ' skipped');
      if (res.failed.length) parts.push(res.failed.length + ' failed');
      toast(parts.join(' · '), 6000);
      S.busy = false;
      render();
      return;
    }
    if (bundle && bundle.schema === PHOTO_UPDATE_SCHEMA) {
      const runUp = createPhotoUpdate({
        drive: S.drive, layout: S.layout, store: S.store, mode: MODE, now, uuid,
        sha256: async (f) => sha256Hex(await f.arrayBuffer()),
        photoThumb: (blob) => Prep.photoThumb(blob),
      });
      const res = await runUp(bundle, async (name) => byName.get(name), (txt, frac) => b.set(txt, frac));
      b.close();
      const parts = [res.updated.length + ' photos replaced'];
      if (res.skipped.length) parts.push(res.skipped.length + ' skipped');
      if (res.failed.length) parts.push(res.failed.length + ' failed');
      toast(parts.join(' · '), 6000);
      S.busy = false;
      render();
      return;
    }
    const run = createBundleImport({
      drive: S.drive, layout: S.layout, store: S.store, mode: MODE, now, uuid,
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      sha256: async (f) => sha256Hex(await f.arrayBuffer()),
      md5: async (f) => md5Hex(await f.arrayBuffer()),
      prepare: (f) => Prep.prepare(f),
      photoThumb: (blob) => Prep.photoThumb(blob),
    });
    const res = await run(bundle, async (name) => byName.get(name), (txt, frac) => b.set(txt, frac));
    b.close();
    const parts = [res.added.length + ' added' + (res.added.some((a) => a.owner === 'elsie') ? ' to Elsie' : '')];
    if (res.skipped.length) parts.push(res.skipped.length + ' skipped');
    if (res.failed.length) parts.push(res.failed.length + ' failed');
    toast(parts.join(' · '), 6000);
  } catch (e) {
    b.close();
    if (e instanceof AuthError) onAuthLost();
    else toast('Import failed: ' + (e && e.message || e), 7000);
  }
  S.busy = false;
  render();
}
async function renderSettings() {
  const c = cat(), removed = c.items.filter((x) => x.removed);
  app.innerHTML = '<div class="view settings"><div class="topnav"><button class="iconbtn" id="back" aria-label="Back">' + ICON.back + '</button><span></span></div>' +
    '<div class="ititle"><h1>Settings</h1></div>' +
    '<div class="panel"><div class="kv"><span>Signed in</span><em>' + esc(S.email) + '</em></div><div class="kv"><span>Mode</span><em>' + (MODE === 'prod' ? 'Your closet' : MODE === 'test' ? 'TEST (separate folder)' : 'Device-only demo') + '</em></div>' +
    (MODE === 'local' ? '' : '<a class="kv" href="https://drive.google.com/drive/folders/' + encodeURIComponent(S.layout.rootId) + '" target="_blank" rel="noopener noreferrer"><span>Drive folder</span><span class="addv">' + (MODE === 'test' ? 'Closet (app) TEST' : 'Closet (app)') + ' ›</span></a>') +
    '<div class="kv"><span>Access</span><em>Only files this app created (drive.file)</em></div></div>' +
    '<div class="section"><h2>Import prepared items</h2><span></span></div>' +
    '<div class="plist"><button class="btn light" id="bundleimport">Import items…</button></div>' +
    '<input id="bundlefile" type="file" accept="application/json,.json,image/*" multiple class="hidden">' +
    '<div class="hint">Select bundle.json together with its photo files to add prepared items with original photos. Duplicates are skipped automatically. A photo-update bundle replaces the shown photos of matching items and keeps the previous photos. A sets bundle groups existing pieces into sets without changing the pieces.</div>' +
    '<div class="section"><h2>Removed items</h2><span>' + removed.length + '</span></div>' +
    (removed.length ? '<div class="plist">' + removed.map((it) => '<div class="prow"><img alt="" data-photo="thumb" data-item="' + esc(it.id) + '"><div><div class="pname">' + esc(it.name) + '</div><div class="pstat">' + (C.ownerOf(it) === 'elsie' ? 'Elsie · ' : '') + 'Removed ' + esc(fmtDate(it.removedAt)) + ' · files in “Removed” folder</div></div><button class="btn light small" data-restore="' + esc(it.id) + '">Restore</button></div>').join('') + '</div>' : '<div class="hint">Nothing removed. Removing never deletes — files move to the Drive folder “Removed”, which you can empty yourself.</div>') +
    '<button class="linkbtn" id="clearcache">Clear this device’s photo cache</button>' +
    (MODE === 'local' ? '' : '<button class="linkbtn danger" id="signout">Sign out</button>') +
    '<div class="credit">Closet ' + esc(APP_VERSION) + '. Clothing type: Marqo-FashionSigLIP (Apache-2.0). Runtime: ONNX Runtime Web (MIT). Fonts: DM Sans and Instrument Serif (SIL OFL 1.1). Notices: <a href="NOTICE.txt">NOTICE.txt</a>.</div></div>';
  renderTabs('closet'); hydrate();
  $('#bundlefile').onchange = (e) => { if (e.target.files && e.target.files.length) importBundleFiles(e.target.files); };
  app.onclick = async (e) => {
    const t = e.target.closest('button'); if (!t) return;
    if (t.id === 'back') return history.length > 1 ? history.back() : go('');
    if (t.id === 'bundleimport') { $('#bundlefile').click(); return; }
    if (t.dataset.restore) return restoreItem(item(t.dataset.restore));
    if (t.id === 'clearcache') { await db.blobs.clear(); urls.clear(); toast('Photo cache cleared (Drive copies untouched)'); }
    if (t.id === 'signout') { if (!confirm('Sign out of Google on this device?')) return; auth.signOut(); await db.blobs.clear().catch(() => {}); location.replace(location.pathname + location.search); }
  };
}

boot();
