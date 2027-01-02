// Node unit tests (no browser): catalog rules, policy re-check, auth fragment validation, Drive client + import queue
// against the in-memory mock Drive (lost responses, hidden Range, checksum mismatch, idempotence, separation).
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import * as C from '../js/core/catalog.js';
import { POLICY_VERSION, MIN_MARGIN } from '../js/core/policy.js';
import { md5Hex, sha256Hex } from '../js/core/hash.js';
import { createMockDrive } from '../js/core/mock-drive.js';
import { createDrive, AuthError } from '../js/core/drive.js';
import { createStore } from '../js/core/store.js';
import { createImportQueue } from '../js/core/import-queue.js';
import { createBundleImport, validateBundle, BUNDLE_SCHEMA } from '../js/core/bundle-import.js';
import { createPhotoUpdate, validatePhotoUpdate, PHOTO_UPDATE_SCHEMA } from '../js/core/photo-update.js';
import { memoryKV } from '../js/core/idb.js';
import * as G from '../js/core/geom.js';
import { parseAuthFragment, buildAuthUrl, redirectUriFor, SCOPE, createAuth, decideBoot, TOKEN_KEY, PENDING_KEY, RETURN_KEY, HINT_KEY } from '../js/core/auth.js';

let pass = 0, failN = 0; const tests = [];
const test = (name, fn) => tests.push([name, fn]);
const NOW = '2026-11-09T05:00:00.000Z';
const REV = 'c56244cc94f92419e8369fa71efdaf403b124ce8';
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const ana = (top, s1, second, s2, prompt = 'a photo of a denim jacket') => ({ status: s1 - s2 >= MIN_MARGIN && top !== 'not_clothing' ? 'ai_suggested' : 'needs_review', category: s1 - s2 >= MIN_MARGIN && top !== 'not_clothing' ? top : null, reason: 'x', policyVersion: POLICY_VERSION, revision: REV,
  ranking: [{ category: top, score: s1, prompt }, { category: second, score: s2 }, { category: 'bags', score: s2 - 0.05 }] });
const fileRef = (o = {}) => ({ id: 'f' + Math.random().toString(36).slice(2, 8), size: 10, ...o });
const recFor = (n, over = {}) => ({ requestId: 'req' + n + 'aaaa', itemId: 'item' + n + 'bbbb', status: 'owned', analysis: ana('outerwear', 0.2, 'tops', 0.15),
  files: { original: fileRef({ sha256: sha('p' + n), verifiedBy: 'sha256' }), display: fileRef(), thumb: fileRef(), cutout: fileRef(), mask: fileRef() }, view: 'cutout', ...over });

// ---------------- catalog ----------------
test('auto type saved only when policy margin met; name from prompt', () => {
  const r = C.addItem(C.emptyCatalog('test', NOW), recFor(1), NOW);
  assert.equal(r.item.category.value, 'outerwear'); assert.equal(r.item.category.source, 'ai_suggested'); assert.equal(r.item.name, 'Denim jacket');
  assert.equal(r.item.brand, ''); assert.equal(r.item.size, ''); assert.equal(r.item.fabric, '');
});
test('close ranking -> Check type with candidates, no invented type', () => {
  const r = C.addItem(C.emptyCatalog('test', NOW), recFor(1, { analysis: ana('tops', 0.2, 'dresses', 0.19) }), NOW);
  assert.equal(r.item.category.value, null); assert.equal(r.item.category.reason, 'close_ranking'); assert.deepEqual(r.item.category.candidates, ['tops', 'dresses']); assert.equal(r.item.name, 'New item');
});
test('not clothing / unavailable / undecodable flagged', () => {
  let c = C.emptyCatalog('test', NOW);
  c = C.addItem(c, recFor(1, { analysis: ana('not_clothing', 0.3, 'tops', 0.1) }), NOW).catalog;
  c = C.addItem(c, recFor(2, { analysis: null, unavailableReason: 'offline' }), NOW).catalog;
  c = C.addItem(c, recFor(3, { analysis: { reason: 'could_not_decode' }, view: 'original', files: { original: fileRef({ sha256: sha('p3'), verifiedBy: 'size_only' }) } }), NOW).catalog;
  assert.deepEqual(c.items.map((x) => x.category.reason), ['may_not_be_clothing', 'not_analyzed', 'could_not_decode']);
  assert.equal(C.counts(c, 'all').check, 3); C.validateCatalog(c);
});
test('policy-inconsistent analysis rejected', () => {
  const bad = ana('outerwear', 0.2, 'tops', 0.15); bad.category = 'shoes';
  assert.throws(() => C.addItem(C.emptyCatalog('test', NOW), recFor(1, { analysis: bad }), NOW), /does not match/);
  const bad2 = ana('outerwear', 0.2, 'tops', 0.15); bad2.policyVersion = 'other';
  assert.throws(() => C.addItem(C.emptyCatalog('test', NOW), recFor(1, { analysis: bad2 }), NOW), /policy version/);
  const bad3 = ana('outerwear', 0.2, 'tops', 0.25); bad3.status = 'ai_suggested'; bad3.category = 'outerwear';
  assert.throws(() => C.addItem(C.emptyCatalog('test', NOW), recFor(1, { analysis: bad3 }), NOW), /not sorted/);
});
test('idempotent request ID; same photo never added twice; conflict on reused ID', () => {
  let c = C.addItem(C.emptyCatalog('test', NOW), recFor(1), NOW).catalog;
  const again = C.addItem(c, recFor(1), NOW); assert.equal(again.duplicate, true); assert.equal(again.catalog, c);
  const samePhoto = C.addItem(c, recFor(1, { requestId: 'otherreq1', itemId: 'otheritem1', status: 'considering' }), NOW); assert.equal(samePhoto.duplicate, true); assert.equal(samePhoto.reason, 'same_photo');
  const r2 = recFor(2); r2.requestId = recFor(1).requestId; assert.throws(() => C.addItem(c, r2, NOW), /Request conflict/);
  assert.equal(c.items.length, 1);
});
test('owned vs considering kept separate; move between', () => {
  let c = C.emptyCatalog('test', NOW);
  c = C.addItem(c, recFor(1), NOW).catalog; c = C.addItem(c, recFor(2, { status: 'considering' }), NOW).catalog;
  assert.equal(C.query(c, { status: 'owned' }).length, 1); assert.equal(C.query(c, { status: 'considering' }).length, 1);
  c = C.setStatus(c, 'item2bbbb', 'owned', NOW).catalog; assert.equal(C.query(c, { status: 'owned' }).length, 2);
  assert.throws(() => C.setStatus(c, 'item2bbbb', 'maybe', NOW));
  assert.throws(() => C.addItem(c, recFor(3, { status: 'wishlist' }), NOW), /Owned or Considering/);
});
test('edit: user type, user-only fields, removed + restore (never hard delete)', () => {
  let c = C.addItem(C.emptyCatalog('test', NOW), recFor(1), NOW).catalog;
  c = C.editItem(c, 'item1bbbb', { category: 'dresses', brand: ' Zara ', name: 'Blue dress' }, NOW).catalog;
  const it = c.items[0]; assert.equal(it.category.source, 'user'); assert.equal(it.brand, 'Zara'); assert.equal(it.nameSource, 'user');
  assert.throws(() => C.applyReanalysis(c, 'item1bbbb', ana('tops', 0.3, 'bags', 0.1), NOW), /set by you/);
  c = C.markRemoved(c, 'item1bbbb', NOW).catalog; assert.equal(c.items.length, 1); assert.equal(C.liveItems(c).length, 0);
  c = C.addItem(c, recFor(9, { files: { ...recFor(9).files, original: fileRef({ sha256: sha('p1'), verifiedBy: 'sha256' }) } }), NOW).catalog; // same photo re-added after removal is allowed
  assert.throws(() => C.restoreItem(c, 'item1bbbb', NOW), /already in your closet/);
});
test('outfits: upsert by id (no duplicates), considering marked, validation', () => {
  let c = C.emptyCatalog('test', NOW);
  c = C.addItem(c, recFor(1), NOW).catalog; c = C.addItem(c, recFor(2, { status: 'considering' }), NOW).catalog;
  const o = { id: 'outfit0001', name: 'Weekend trip', occasion: 'Trip', pieces: [{ itemId: 'item1bbbb', x: 0.3, y: 0.3, w: 0.4, rot: -3, z: 1 }, { itemId: 'item2bbbb', x: 0.7, y: 0.7, w: 0.3, rot: 4, z: 2 }] };
  c = C.upsertOutfit(c, o, NOW).catalog; c = C.upsertOutfit(c, { ...o, name: 'Weekend trip 2' }, NOW).catalog;
  assert.equal(c.outfits.length, 1); assert.equal(c.outfits[0].name, 'Weekend trip 2');
  assert.deepEqual(C.outfitSummary(c, c.outfits[0]), { pieces: 2, notOwned: 1 });
  assert.throws(() => C.upsertOutfit(c, { ...o, pieces: [o.pieces[0], o.pieces[0]] }, NOW), /only once/);
  assert.throws(() => C.upsertOutfit(c, { ...o, pieces: [{ ...o.pieces[0], itemId: 'nope00000' }] }, NOW), /unknown item/);
  C.validateCatalog(c);
});
test('validateCatalog rejects tampering', () => {
  let c = C.addItem(C.emptyCatalog('test', NOW), recFor(1), NOW).catalog;
  const t = JSON.parse(JSON.stringify(c)); t.items[0].status = 'both'; assert.throws(() => C.validateCatalog(t));
  const t2 = JSON.parse(JSON.stringify(c)); t2.items[0].category.margin = 0.001; assert.throws(() => C.validateCatalog(t2), /policy/);
  const t3 = JSON.parse(JSON.stringify(c)); t3.items.push({ ...t3.items[0], id: 'item7bbbb' }); assert.throws(() => C.validateCatalog(t3));
});

// ---------------- board geometry ----------------
test('board gestures: drag, pinch scale/rotate, handle, clamps', () => {
  const p = { itemId: 'a', x: 0.5, y: 0.5, w: 0.4, rot: 0, z: 1 };
  const d = G.drag(p, 40, -20, 400, 400); assert.equal(d.x, 0.6); assert.equal(d.y, 0.45);
  const pz = G.pinch(p, { x: 100, y: 200 }, { x: 300, y: 200 }, { x: 100, y: 200 }, { x: 100, y: 600 }, 400, 400);
  assert.ok(Math.abs(pz.w - 0.8) < 1e-9); assert.equal(pz.rot, 90);
  const h = G.handle(p, { x: 200, y: 200 }, { x: 300, y: 300 }, { x: 400, y: 400 }); assert.ok(Math.abs(h.w - 0.8) < 1e-9); assert.equal(h.rot, 0);
  assert.equal(G.drag(p, 1e6, 0, 400, 400).x, G.LIMITS.xyMax); assert.equal(G.pinch(p, { x: 0, y: 0 }, { x: 10, y: 0 }, { x: 0, y: 0 }, { x: 1000, y: 0 }, 400, 400).w, G.LIMITS.wMax);
  assert.equal(G.handle({ ...p, rot: 170 }, { x: 0, y: 0 }, { x: 1, y: 0 }, { x: 0, y: 1 }).rot, -100);
  const placed = G.place('shoes', [], 1); assert.ok(placed.x > 0.5 && placed.y > 0.6);
  assert.deepEqual(G.toFront([p, { ...p, itemId: 'b', z: 5 }], 'a').map((x) => x.z), [6, 5]);
});

// ---------------- auth ----------------
test('auth fragment: drive.file only, state checked, broad scope refused', () => {
  const ok = parseAuthFragment('#state=s1&access_token=tok&token_type=Bearer&expires_in=3599&scope=' + encodeURIComponent(SCOPE), 's1', 0);
  assert.equal(ok.ok, true); assert.equal(ok.expiresAt, 3599000);
  assert.equal(parseAuthFragment('#state=s2&access_token=tok&token_type=Bearer&scope=' + encodeURIComponent(SCOPE), 's1', 0).error, 'state_mismatch');
  assert.equal(parseAuthFragment('#state=s1&access_token=tok&token_type=Bearer&scope=' + encodeURIComponent(SCOPE + ' https://www.googleapis.com/auth/drive'), 's1', 0).error, 'scope_too_broad');
  assert.equal(parseAuthFragment('#state=s1&error=interaction_required', 's1', 0).error, 'interaction_required');
  const url = new URL(buildAuthUrl({ clientId: 'cid', redirectUri: 'https://bradthedentist.github.io/closet/oauth.html', state: 's', prompt: 'none', loginHint: 'a@b', hd: 'x.com' }));
  assert.equal(url.searchParams.get('scope'), SCOPE); assert.equal(url.searchParams.get('response_type'), 'token'); assert.equal(url.searchParams.get('include_granted_scopes'), 'false');
  assert.equal(redirectUriFor(new URL('https://bradthedentist.github.io/closet/?test=1')), 'https://bradthedentist.github.io/closet/oauth.html');
  assert.equal(redirectUriFor(new URL('http://localhost:8080/?test=1')), 'http://localhost:8080/');
});

// ---------------- Drive + queue ----------------
function rig(opts = {}) {
  const mock = createMockDrive(opts);
  let token = 'mock-token';
  const drive = createDrive({ fetch: mock.fetch, getToken: async () => token, sleep: async () => {} });
  return { mock, drive, setToken: (t) => (token = t) };
}
const photo = (n, size = 3000, type = 'image/jpeg') => { const b = crypto.createHash('sha512').update('seed' + n).digest(); const u = new Uint8Array(size); for (let i = 0; i < size; i++) u[i] = b[i % 64] ^ (i & 255); return new File([u], 'IMG_' + n + '.jpeg', { type }); };
async function makeQueue(r, mode = 'test', over = {}) {
  const layout = await r.drive.ensureLayout(mode);
  const store = createStore({ drive: r.drive, layout, mode, cache: memoryKV(), now: () => NOW });
  await store.load();
  const pending = memoryKV();
  const d = { drive: r.drive, layout, store, pending, mode, now: () => NOW, sleep: async () => {}, uuid: () => crypto.randomUUID().replace(/-/g, ''),
    sha256: async (f) => sha256Hex(new Uint8Array(await f.arrayBuffer())), md5: async (f) => md5Hex(new Uint8Array(await f.arrayBuffer())),
    prepare: async (f) => (f.type === 'image/heic' && over.noHeic ? { ok: false } : { ok: true, blob: new Blob([new Uint8Array(50).fill(1)], { type: 'image/jpeg' }), width: 100, height: 120, sourceWidth: 4032, sourceHeight: 3024 }),
    classify: over.classify || (async () => ana('outerwear', 0.2, 'tops', 0.15)),
    cutout: ('cutout' in over ? over.cutout : (async () => ({ cutoutBlob: new Blob([new Uint8Array(40).fill(2)], { type: 'image/png' }), maskBlob: new Blob([new Uint8Array(30).fill(3)], { type: 'image/png' }), thumbBlob: new Blob([new Uint8Array(20).fill(4)], { type: 'image/png' }), info: { model: 'mock', inputSize: 640 } }))),
    photoThumb: async () => new Blob([new Uint8Array(25).fill(5)], { type: 'image/jpeg' }), releaseClassifier: async () => {}, onStatus: () => {} };
  return { q: createImportQueue(d), store, pending, layout, d };
}
test('layout: private app folders, TEST separate from production, no permission calls', async () => {
  const r = rig();
  const t = await r.drive.ensureLayout('test'), p = await r.drive.ensureLayout('prod'), t2 = await r.drive.ensureLayout('test');
  assert.notEqual(t.rootId, p.rootId); assert.deepEqual(t, t2);
  assert.equal(r.mock.files.get(t.rootId).name, 'Closet (app) TEST'); assert.equal(r.mock.files.get(p.rootId).name, 'Closet (app)');
  assert.equal(r.mock.violations.length, 0);
});
test('add 3 photos: originals byte-identical + verified, cutout/mask/thumb/display, one commit each', async () => {
  const r = rig(); const { q, store } = await makeQueue(r);
  const files = [photo(1), photo(2, 9 * 1024 * 1024 + 7), photo(3, 500, 'image/heic')];
  const out = await q.run(files, 'owned');
  assert.deepEqual(out.results.map((x) => x.outcome), ['added', 'added', 'added']);
  const originals = r.mock.byRole('original'); assert.equal(originals.length, 3);
  for (const f of files) { const d = originals.find((o) => o.name === f.name); assert.ok(Buffer.from(d.bytes).equals(Buffer.from(await f.arrayBuffer()))); }
  for (const role of ['cutout', 'mask', 'thumb', 'display']) assert.equal(r.mock.byRole(role).length, 3, role);
  assert.equal(store.get().items.length, 3); assert.ok(store.get().items.every((i) => i.files.original.verifiedBy === 'sha256'));
  assert.equal(r.mock.violations.length, 0);
});
test('re-adding same photos: no new files, reported as duplicate (Owned or Considering)', async () => {
  const r = rig(); const { q, store } = await makeQueue(r);
  await q.run([photo(1)], 'owned');
  const n = r.mock.files.size;
  const out = await q.run([photo(1), photo(1)], 'considering');
  assert.deepEqual(out.results.map((x) => x.outcome), ['duplicate', 'duplicate']); assert.equal(r.mock.files.size, n); assert.equal(store.get().items.length, 1);
});
test('lost commit response then retry -> exactly one item, one original', async () => {
  const r = rig(); const { q, store } = await makeQueue(r);
  r.mock.fault((m, u) => m === 'PATCH' && u.pathname.startsWith('/upload/drive/v3/files/') && u.searchParams.get('uploadType') === 'media', { after: () => {}, times: 1 });
  const out1 = await q.run([photo(5)], 'owned');
  // the catalog write landed on Drive but the response was lost; client retries with same request id -> reloads remote
  const out2 = await q.run([photo(5)], 'owned');
  const all = [...out1.results, ...out2.results].map((x) => x.outcome);
  assert.ok(all.includes('added') || all.includes('duplicate'), all.join());
  await store.load(); assert.equal(store.get().items.length, 1); assert.equal(r.mock.byRole('original').length, 1);
});
test('resumable: lost chunk response + hidden Range header still completes byte-exact', async () => {
  const r = rig({ exposeRange: false }); const { q } = await makeQueue(r);
  let n = 0; r.mock.fault((m, u, init) => m === 'PUT' && u.searchParams.get('upload_id') && /^bytes 8388608-/.test(init.headers['Content-Range'] || '') && ++n === 1, { after: () => {}, times: 1 });
  const f = photo(7, 20 * 1024 * 1024 + 3);
  const out = await q.run([f], 'owned');
  assert.equal(out.results[0].outcome, 'added', out.results[0].message);
  const o = r.mock.byRole('original'); assert.equal(o.length, 1); assert.ok(Buffer.from(o[0].bytes).equals(Buffer.from(await f.arrayBuffer())));
});
test('reload mid-upload: saved session resumes, no second original', async () => {
  const r = rig(); const { q, pending } = await makeQueue(r);
  const f = photo(8, 18 * 1024 * 1024);
  r.mock.fault((m, u, init) => m === 'PUT' && /^bytes 8388608-/.test(init.headers['Content-Range'] || ''), { before: () => { throw new TypeError('offline'); }, times: 99 });
  const out1 = await q.run([f], 'owned'); assert.equal(out1.results[0].outcome, 'failed');
  const keys = await pending.keys(); assert.equal(keys.length, 1); const p = await pending.get(keys[0]); assert.ok(p.session && p.session.uri);
  r.mock.clearFaults();
  const again = await makeQueue(r); // new queue instance = app reload; same device pending store
  const q2 = createImportQueue({ ...again.d, pending });
  const out2 = await q2.run([f], 'owned');
  assert.equal(out2.results[0].outcome, 'added', out2.results[0].message);
  assert.equal(r.mock.sessions.size, 1, 'session reused, not restarted');
  const o = r.mock.byRole('original'); assert.equal(o.length, 1); assert.ok(Buffer.from(o[0].bytes).equals(Buffer.from(await f.arrayBuffer())));
  assert.equal(again.store.get().items.length, 1);
});
test('checksum mismatch -> original quarantined to Removed, not committed', async () => {
  const r = rig(); const { q, store, layout } = await makeQueue(r);
  r.mock.fault((m, u, init) => m === 'PUT' && u.searchParams.get('upload_id') && !/\*/.test(init.headers['Content-Range'] || ''), { before: () => null, times: 1 });
  const realFetch = r.mock.fetch; let flipped = false;
  const drive = createDrive({ fetch: async (url, init) => { const res = await realFetch(url, init); if (!flipped && /upload_id/.test(url) && res.status === 200) { flipped = true; const j = await res.clone().json(); r.mock.tamper(j.id, new Uint8Array(3000).fill(9)); } return res; }, getToken: async () => 'mock-token', sleep: async () => {} });
  const { q: q2 } = await makeQueue({ mock: r.mock, drive });
  const out = await q2.run([photo(9)], 'owned');
  assert.equal(out.results[0].outcome, 'failed'); assert.match(out.results[0].message, /did not match/);
  const o = r.mock.byRole('original')[0]; assert.ok(o.parents.includes((await r.drive.ensureLayout('test')).removed));
});
test('md5-only Drive checksum and delayed checksum both verify', async () => {
  const r = rig({ checksums: 'md5' }); const { q, store } = await makeQueue(r);
  await q.run([photo(10)], 'owned'); assert.equal(store.get().items[0].files.original.verifiedBy, 'md5');
  const r2 = rig(); r2.mock.state.checksumDelay = 2; const m2 = await makeQueue(r2); await m2.q.run([photo(11)], 'owned');
  assert.equal(m2.store.get().items[0].files.original.verifiedBy, 'sha256');
});
test('expired token stops batch, keeps pending, later run resumes with same request ID', async () => {
  const r = rig(); const { q, pending, store } = await makeQueue(r);
  r.setToken('expired');
  const out = await q.run([photo(12), photo(13)], 'considering'); assert.equal(out.stopped, 'auth');
  assert.equal((await pending.keys()).length, 2); const before = (await pending.get((await pending.keys())[0])).requestId;
  r.setToken('mock-token');
  const out2 = await q.run([photo(12), photo(13)], 'considering');
  assert.deepEqual(out2.results.map((x) => x.outcome), ['added', 'added']);
  assert.ok(store.get().items.some((i) => i.requestId === before)); assert.equal((await pending.keys()).length, 0);
  assert.ok(store.get().items.every((i) => i.status === 'considering'));
});
test('recognizer down -> saved as not analyzed (never a made-up type); cutout failure -> original view', async () => {
  const r = rig(); const { q, store } = await makeQueue(r, 'test', { classify: async () => { throw new Error('no wasm'); }, cutout: async () => { throw new Error('out of memory'); } });
  const out = await q.run([photo(14)], 'owned');
  assert.equal(out.results[0].outcome, 'added'); assert.equal(out.results[0].cutoutFailed, true);
  const it = store.get().items[0]; assert.equal(it.category.value, null); assert.equal(it.category.reason, 'not_analyzed'); assert.equal(it.view, 'original'); assert.ok(it.files.thumb);
});
test('undecodable (HEIC on desktop): original still saved, item flagged', async () => {
  const r = rig(); const { q, store } = await makeQueue(r, 'test', { noHeic: true });
  const out = await q.run([photo(15, 4000, 'image/heic')], 'owned');
  assert.equal(out.results[0].outcome, 'added'); assert.equal(store.get().items[0].category.reason, 'could_not_decode'); assert.equal(r.mock.byRole('original').length, 1);
});
test('concurrent change on another device is merged, not overwritten', async () => {
  const r = rig(); const a = await makeQueue(r); await a.q.run([photo(16)], 'owned');
  const layout = await r.drive.ensureLayout('test');
  const other = createStore({ drive: r.drive, layout, mode: 'test', cache: memoryKV(), now: () => NOW }); await other.load();
  await other.apply((c) => C.editItem(c, c.items[0].id, { notes: 'from phone' }, NOW));
  await a.store.apply((c) => C.upsertOutfit(c, { id: 'outfit0002', name: 'Dinner', occasion: '', pieces: [{ itemId: c.items[0].id, x: 0.5, y: 0.5, w: 0.5, rot: 0, z: 1 }] }, NOW));
  await other.load(); assert.equal(other.get().items[0].notes, 'from phone'); assert.equal(other.get().outfits.length, 1);
});
test('removal moves files to Removed folder (no delete endpoint exists)', async () => {
  const r = rig(); const { q, store, layout } = await makeQueue(r); await q.run([photo(17)], 'owned');
  const it = store.get().items[0];
  for (const role of Object.keys(it.files)) await r.drive.move(it.files[role].id, layout.removed, role === 'original' ? layout.originals : undefined);
  await store.apply((c) => C.markRemoved(c, it.id, NOW));
  assert.ok(r.mock.files.get(it.files.original.id).parents.includes(layout.removed)); assert.equal(r.mock.files.size > 0, true);
  assert.ok(!r.mock.log.some((l) => l.startsWith('DELETE')));
});


// ---------------- stay signed in ----------------
const memStorage = (init = {}) => { const m = new Map(Object.entries(init)); return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => { m.set(k, String(v)); }, removeItem: (k) => { m.delete(k); }, _m: m }; };
const fakeLoc = (search = '?test=1') => ({ origin: 'https://bradthedentist.github.io', pathname: '/closet/', search, hash: '', assigned: null, assign(u) { this.assigned = u; } });
const frag = (state, extra = 'access_token=tok&token_type=Bearer&expires_in=3599&scope=' + encodeURIComponent(SCOPE)) => '#state=' + state + '&' + extra;
function device({ local = memStorage(), session = memStorage(), t = 1_000_000 } = {}) {
  const clock = { t }; const loc = fakeLoc();
  const mk = () => createAuth({ clientId: 'cid', hd: 'x.com', storage: session, local, location: loc, now: () => clock.t });
  return { local, session, clock, loc, mk };
}
function signIn(d, { silent = false } = {}) {
  const a = d.mk(); a.start({ silent });
  const state = JSON.parse(d.local.getItem(PENDING_KEY)).state;
  d.local.setItem(RETURN_KEY, frag(state));
  const b = d.mk(); const r = b.consume(); return { b, r, url: new URL(d.loc.assigned) };
}

test('stay signed in: token kept in localStorage, survives closing the app (new sessionStorage)', () => {
  const d = device(); const { b, r } = signIn(d);
  assert.equal(r.ok, true); assert.equal(b.token(), 'tok');
  assert.ok(d.local.getItem(TOKEN_KEY)); assert.equal(d.session.getItem(TOKEN_KEY), null);
  b.rememberHint('romy@example.com');
  const reopened = d.mk.call(null); const fresh = createAuth({ clientId: 'cid', storage: memStorage(), local: d.local, location: fakeLoc(), now: () => d.clock.t + 5 * 60e3 });
  assert.equal(fresh.token(), 'tok'); assert.equal(fresh.bootDecision(null), 'signed_in');
  d.clock.t += 60 * 60e3; assert.equal(fresh.token(), null); // ~1 h later it is gone
});

test('stay signed in: old sessionStorage token from v1.0.1 is migrated', () => {
  const session = memStorage({ [TOKEN_KEY]: JSON.stringify({ token: 'old', expiresAt: 2_000_000 }) });
  const local = memStorage();
  const a = createAuth({ clientId: 'cid', storage: session, local, location: fakeLoc(), now: () => 1_000_000 });
  assert.equal(a.token(), 'old'); assert.ok(local.getItem(TOKEN_KEY)); assert.equal(session.getItem(TOKEN_KEY), null);
});

test('stay signed in: remembered device with expired token does one silent renewal with login_hint, no chooser', () => {
  const d = device({ local: memStorage({ [HINT_KEY]: 'romy@example.com' }) });
  const a = d.mk(); assert.equal(a.bootDecision(null), 'silent');
  a.start({ silent: true });
  const u = new URL(d.loc.assigned);
  assert.equal(u.searchParams.get('prompt'), 'none'); assert.equal(u.searchParams.get('login_hint'), 'romy@example.com');
  assert.equal(u.searchParams.get('scope'), SCOPE); assert.equal(u.searchParams.get('response_type'), 'token');
  // silent attempt that never returns: reopening within 10 min shows the sign-in screen instead of looping
  assert.equal(d.mk().bootDecision(null), 'welcome');
  d.clock.t += 11 * 60e3; assert.equal(d.mk().bootDecision(null), 'silent');
});

test('stay signed in: silent refusal shows sign-in screen; Continue uses hint and never forces select_account', () => {
  const d = device({ local: memStorage({ [HINT_KEY]: 'romy@example.com' }) });
  const a = d.mk(); a.start({ silent: true });
  const state = JSON.parse(d.local.getItem(PENDING_KEY)).state;
  d.local.setItem(RETURN_KEY, frag(state, 'error=login_required'));
  const b = d.mk(); const r = b.consume();
  assert.equal(r.ok, false); assert.equal(r.silent, true);
  assert.equal(b.bootDecision(r), 'welcome_expired');
  b.start({ silent: false });
  const u = new URL(d.loc.assigned);
  assert.equal(u.searchParams.get('prompt'), null); assert.equal(u.searchParams.get('login_hint'), 'romy@example.com');
});

test('stay signed in: new device asks normally; sign out forgets token + email and stops silent renewal', () => {
  const d = device(); const a = d.mk(); assert.equal(a.bootDecision(null), 'welcome');
  a.start({ silent: false }); assert.equal(new URL(d.loc.assigned).searchParams.get('prompt'), 'select_account');
  const e = device(); const { b } = signIn(e); b.rememberHint('romy@example.com');
  b.signOut();
  assert.equal(e.local.getItem(TOKEN_KEY), null); assert.equal(b.hasHint(), false);
  assert.equal(e.mk().bootDecision(null), 'welcome');
});

test('stay signed in: round trip still completes if sessionStorage is dropped; stale or stray returns ignored', () => {
  const d = device(); const a = d.mk(); a.start({ silent: false });
  const state = JSON.parse(d.local.getItem(PENDING_KEY)).state;
  d.local.setItem(RETURN_KEY, frag(state));
  const b = createAuth({ clientId: 'cid', storage: memStorage(), local: d.local, location: fakeLoc(), now: () => d.clock.t });
  assert.equal(b.consume().ok, true);
  // stray fragment with no pending sign-in
  d.local.setItem(RETURN_KEY, frag('zzz'));
  const c = d.mk(); const r = c.consume(); assert.equal(r.error, 'no_pending_sign_in'); assert.equal(c.bootDecision(r), 'signed_in');
  // old pending (>15 min) is refused
  const f = device(); f.mk().start({ silent: false });
  const st2 = JSON.parse(f.local.getItem(PENDING_KEY)).state; f.local.setItem(RETURN_KEY, frag(st2)); f.clock.t += 16 * 60e3;
  assert.equal(f.mk().consume().error, 'pending_expired');
  // broad scope still refused and not stored
  const g = device(); g.mk().start({ silent: false });
  const st3 = JSON.parse(g.local.getItem(PENDING_KEY)).state;
  g.local.setItem(RETURN_KEY, frag(st3, 'access_token=tok&token_type=Bearer&expires_in=3599&scope=' + encodeURIComponent(SCOPE + ' https://www.googleapis.com/auth/drive')));
  const h = g.mk(); assert.equal(h.consume().error, 'scope_too_broad'); assert.equal(h.token(), null);
});

test('stay signed in: boot decision table', () => {
  const now = 1e9;
  assert.equal(decideBoot({ hasToken: false, hint: '', signedOut: false, silentAt: 0, result: null, now }), 'welcome');
  assert.equal(decideBoot({ hasToken: false, hint: 'a@b', signedOut: true, silentAt: 0, result: null, now }), 'welcome');
  assert.equal(decideBoot({ hasToken: false, hint: 'a@b', signedOut: false, silentAt: 0, result: null, now }), 'silent');
  assert.equal(decideBoot({ hasToken: true, hint: '', signedOut: false, silentAt: 0, result: { ok: true }, now }), 'signed_in');
  assert.equal(decideBoot({ hasToken: false, hint: 'a@b', signedOut: false, silentAt: 0, result: { ok: false, silent: true, error: 'interaction_required' }, now }), 'welcome_expired');
  assert.equal(decideBoot({ hasToken: false, hint: 'a@b', signedOut: false, silentAt: 0, result: { ok: false, silent: false, error: 'access_denied' }, now }), 'welcome');
});


// ---------------- closet loading guards ----------------
const rootsNamed = (r, name) => [...r.mock.files.values()].filter((f) => f.name === name && f.mimeType === 'application/vnd.google-apps.folder');
const catalogsIn = (r, rootId) => [...r.mock.files.values()].filter((f) => f.name === 'closet-catalog.json' && f.parents.includes(rootId));

test('loading: existing TEST folder is reused on every later open (no duplicate folder or catalog)', async () => {
  const r = rig(); const { q, layout } = await makeQueue(r); await q.run([photo(31), photo(32)], 'owned');
  for (let i = 0; i < 3; i++) {
    const l2 = await r.drive.ensureLayout('test'); assert.equal(l2.rootId, layout.rootId);
    const st = createStore({ drive: r.drive, layout: l2, mode: 'test', cache: memoryKV() }); await st.load();
    assert.equal(st.get().items.length, 2);
  }
  assert.equal(rootsNamed(r, 'Closet (app) TEST').length, 1); assert.equal(catalogsIn(r, layout.rootId).length, 1);
});

test('loading: root folder that lost its appProperties tag is found by name, not duplicated', async () => {
  const r = rig(); const { q, layout } = await makeQueue(r); await q.run([photo(33)], 'owned');
  r.mock.files.get(layout.rootId).appProperties = {};
  const l2 = await r.drive.ensureLayout('test');
  assert.equal(l2.rootId, layout.rootId); assert.equal(rootsNamed(r, 'Closet (app) TEST').length, 1);
  const st = createStore({ drive: r.drive, layout: l2, mode: 'test', cache: memoryKV() }); await st.load();
  assert.equal(st.get().items.length, 1);
});

test('loading: duplicate empty TEST folder + empty catalog never hides the folder that has the clothes', async () => {
  const r = rig(); const { q, layout } = await makeQueue(r); await q.run([photo(34), photo(35)], 'owned');
  const dup = await r.drive.ensureLayout('test'); // sanity: same root before the duplicate exists
  assert.equal(dup.rootId, layout.rootId);
  // simulate a duplicate created by mistake (newer, empty)
  const dupRoot = { id: 'duproot1', name: 'Closet (app) TEST', mimeType: 'application/vnd.google-apps.folder', parents: ['root'], appProperties: { closetApp: 'root-v1', closetMode: 'test' }, bytes: null, version: 1, modifiedTime: '2026-12-26T19:37:10.000Z', createdTime: '2026-12-26T19:37:10.000Z' };
  r.mock.files.set(dupRoot.id, dupRoot);
  const empty = C.emptyCatalog ? C.emptyCatalog('test', NOW) : null;
  const bytes = new TextEncoder().encode(JSON.stringify(empty));
  r.mock.files.set('dupcat1', { id: 'dupcat1', name: 'closet-catalog.json', mimeType: 'application/json', parents: ['duproot1'], appProperties: { closetApp: 'catalog-v1', closetMode: 'test' }, bytes, version: 1, modifiedTime: '2026-12-26T19:37:19.000Z', createdTime: '2026-12-26T19:37:19.000Z' });
  const l2 = await r.drive.ensureLayout('test');
  assert.equal(l2.rootId, layout.rootId);
  const st = createStore({ drive: r.drive, layout: l2, mode: 'test', cache: memoryKV() }); await st.load();
  assert.equal(st.get().items.length, 2);
  assert.equal(rootsNamed(r, 'Closet (app) TEST').length, 2); // duplicate left alone (never deleted)
});

test('loading: two catalogs in one folder -> the one with items wins', async () => {
  const r = rig(); const { layout } = await makeQueue(r);
  const { q } = await makeQueue(r); await q.run([photo(36)], 'owned');
  const bytes = new TextEncoder().encode(JSON.stringify(C.emptyCatalog('test', NOW)));
  r.mock.files.set('emptycat', { id: 'emptycat', name: 'closet-catalog.json', mimeType: 'application/json', parents: [layout.rootId], appProperties: { closetApp: 'catalog-v1', closetMode: 'test' }, bytes, version: 1, modifiedTime: '2026-11-01T00:00:00.000Z', createdTime: '2026-11-01T00:00:00.000Z' });
  const st = createStore({ drive: r.drive, layout, mode: 'test', cache: memoryKV() }); await st.load();
  assert.equal(st.get().items.length, 1); assert.equal(st.isBlocked(), false);
});

test('loading: empty Drive catalog never replaces a non-empty device copy; writes paused', async () => {
  const r = rig(); const { q, store, layout } = await makeQueue(r); await q.run([photo(37), photo(38)], 'considering');
  const cache = memoryKV(); await cache.set('catalog:test', { json: store.get(), version: '1' });
  for (const f of catalogsIn(r, layout.rootId)) f.bytes = new TextEncoder().encode(JSON.stringify(C.emptyCatalog('test', NOW)));
  const st = createStore({ drive: r.drive, layout, mode: 'test', cache }); await st.load();
  assert.equal(st.get().items.length, 2); assert.equal(st.isBlocked(), true);
  await assert.rejects(() => st.apply((c) => C.markRemoved(c, c.items[0].id, NOW)), (e) => e.code === 'catalog_guard');
  const onDrive = JSON.parse(new TextDecoder().decode(catalogsIn(r, layout.rootId)[0].bytes)); assert.equal(onDrive.items.length, 0);
});

test('loading: missing Drive catalog + non-empty device copy -> no new empty catalog created', async () => {
  const r = rig(); const { q, store, layout } = await makeQueue(r); await q.run([photo(39)], 'owned');
  const cache = memoryKV(); await cache.set('catalog:test', { json: store.get(), version: '1' });
  for (const f of catalogsIn(r, layout.rootId)) r.mock.files.delete(f.id);
  const st = createStore({ drive: r.drive, layout, mode: 'test', cache }); await st.load();
  assert.equal(st.get().items.length, 1); assert.equal(st.isBlocked(), true);
  assert.equal(catalogsIn(r, layout.rootId).length, 0);
});

test('loading: first use still creates one empty catalog; removing every item is still allowed', async () => {
  const r = rig(); const { q, store, layout } = await makeQueue(r);
  assert.equal(catalogsIn(r, layout.rootId).length, 1); assert.equal(store.get().items.length, 0);
  await q.run([photo(40)], 'owned');
  const id = store.get().items[0].id; await store.apply((c) => C.markRemoved(c, id, NOW));
  assert.equal(store.get().items.length, 1); assert.equal(store.get().items[0].removed, true);
});


test('sweaters category is supported and outerwear displays as Jacket/Jackets', () => {
  assert.equal(C.CATEGORY_LABELS.sweaters, 'Sweater');
  assert.equal(C.CATEGORY_PLURAL.sweaters, 'Sweaters');
  assert.equal(C.CATEGORY_LABELS.outerwear, 'Jacket');
  assert.equal(C.CATEGORY_PLURAL.outerwear, 'Jackets');
  let c = C.emptyCatalog('test', NOW);
  c = C.importItem(c, { requestId: 'reqsweat1', itemId: 'itsweat1', status: 'owned', name: 'Kriss Kross Sweater', category: 'sweaters', size: 'M', files: { original: fileRef({ sha256: sha('sw1'), verifiedBy: 'sha256' }), display: fileRef(), thumb: fileRef() }, source: { filename: 'sw.jpg' } }, NOW).catalog;
  assert.equal(c.items[0].category.value, 'sweaters');
  assert.equal(c.items[0].view, 'original');
  assert.equal(C.counts(c, 'all').sweaters, 1);
  assert.doesNotThrow(() => C.validateCatalog(c));
});

test('original-only import queue (cutout: null) saves original + display + thumb with zero cutout files', async () => {
  const r = rig();
  const { q, store } = await makeQueue(r, 'test', { cutout: null });
  const out = await q.run([photo(55)], 'owned');
  assert.equal(out.results[0].outcome, 'added');
  assert.equal(out.results[0].cutoutFailed, false);
  assert.equal(store.get().items[0].view, 'original');
  assert.equal(r.mock.byRole('cutout').length, 0);
  assert.equal(r.mock.byRole('mask').length, 0);
  assert.equal(r.mock.byRole('thumb').length, 1);
});

test('bundle import adds prepared items with original photos and is idempotent on re-run', async () => {
  const r = rig();
  const layout = await r.drive.ensureLayout('test');
  const store = createStore({ drive: r.drive, layout, mode: 'test', now: () => NOW });
  await store.load();
  const f1 = photo(61), f2 = photo(62);
  const byName = new Map([[f1.name, f1], [f2.name, f2]]);
  let seq = 0;
  const run = createBundleImport({
    drive: r.drive, layout, store, mode: 'test', now: () => NOW, uuid: () => 'bid' + (++seq) + 'xxxxxx',
    sleep: async () => {},
    sha256: async (f) => sha256Hex(await f.arrayBuffer()),
    md5: async (f) => md5Hex(await f.arrayBuffer()),
    prepare: async () => ({ ok: true, blob: new Blob([new Uint8Array(40).fill(7)], { type: 'image/jpeg' }), sourceWidth: 800, sourceHeight: 1000 }),
    photoThumb: async () => new Blob([new Uint8Array(20).fill(8)], { type: 'image/jpeg' }),
  });
  const bundle = { schema: BUNDLE_SCHEMA, items: [
    { seedKey: 'romy-01', name: 'Tigger tee', brand: '', size: '', notes: '', category: 'tops', status: 'owned', file: f1.name },
    { seedKey: 'romy-42', name: 'Kriss Kross Sweater', brand: '', size: 'M', notes: 'Color: Yellow', category: 'sweaters', status: 'owned', file: f2.name },
  ] };
  assert.equal(validateBundle(bundle), true);
  const res1 = await run(bundle, async (n) => byName.get(n));
  assert.equal(res1.added.length, 2);
  assert.equal(res1.skipped.length, 0);
  assert.equal(res1.failed.length, 0);
  assert.equal(store.get().items.length, 2);
  assert.equal(store.get().items[1].category.value, 'sweaters');
  const res2 = await run(bundle, async (n) => byName.get(n));
  assert.equal(res2.added.length, 0);
  assert.equal(res2.skipped.length, 2);
  assert.equal(store.get().items.length, 2);
});

// ---------------- Elsie tab ----------------
test('owners: existing items without owner are Romy; validation accepts old catalogs and rejects bad owner', () => {
  let c = C.emptyCatalog('test', NOW);
  c = C.addItem(c, recFor(1), NOW).catalog;
  assert.equal(C.ownerOf(c.items[0]), 'romy');
  assert.ok(!('owner' in c.items[0]), 'Romy items are not rewritten with an owner field');
  assert.equal(C.validateCatalog(c), true);
  const bad = JSON.parse(JSON.stringify(c)); bad.items[0].owner = 'someone';
  assert.throws(() => C.validateCatalog(bad));
  assert.throws(() => C.normalizeOwner('bob'));
  assert.equal(C.normalizeOwner('Elsie'), 'elsie');
});
test('owners: Elsie items stay out of Romy counts/queries and vice versa; same photo allowed once per person', () => {
  let c = C.emptyCatalog('test', NOW);
  c = C.addItem(c, recFor(1), NOW).catalog;
  const before = JSON.stringify(c.items[0]);
  const r = C.addItem(c, recFor(1, { requestId: 'reqelsie1aa', itemId: 'itemelsie1b', owner: 'elsie' }), NOW);
  assert.equal(r.duplicate, false);
  c = r.catalog;
  assert.equal(c.items[1].owner, 'elsie');
  assert.equal(JSON.stringify(c.items[0]), before, 'Romy item unchanged');
  assert.equal(C.counts(c, 'all', 'romy').all, 1);
  assert.equal(C.counts(c, 'all', 'elsie').all, 1);
  assert.equal(C.query(c, { owner: 'romy' }).length, 1);
  assert.equal(C.query(c, { owner: 'elsie' })[0].id, 'itemelsie1b');
  assert.equal(C.addItem(c, recFor(1, { requestId: 'reqelsie2aa', itemId: 'itemelsie2b', owner: 'elsie' }), NOW).duplicate, true);
  assert.equal(C.validateCatalog(c), true);
});
test('owners: outfits are kept per person and cannot mix Romy and Elsie pieces', () => {
  let c = C.emptyCatalog('test', NOW);
  c = C.addItem(c, recFor(1), NOW).catalog;
  c = C.addItem(c, recFor(2, { owner: 'elsie' }), NOW).catalog;
  const [romy, elsie] = c.items;
  const pc = (id) => ({ itemId: id, x: 0.5, y: 0.5, w: 0.3, rot: 0, z: 1 });
  c = C.upsertOutfit(c, { id: 'outfitromy1', name: 'Dinner', occasion: '', pieces: [pc(romy.id)] }, NOW).catalog;
  assert.ok(!('owner' in c.outfits[0]));
  c = C.upsertOutfit(c, { id: 'outfitelsie1', name: 'Park', occasion: '', pieces: [pc(elsie.id)], owner: 'elsie' }, NOW).catalog;
  assert.equal(c.outfits[1].owner, 'elsie');
  assert.deepEqual(C.outfitsOwnedBy(c, 'romy').map((o) => o.id), ['outfitromy1']);
  assert.deepEqual(C.outfitsOwnedBy(c, 'elsie').map((o) => o.id), ['outfitelsie1']);
  c = C.upsertOutfit(c, { id: 'outfitelsie1', name: 'Park day', occasion: '', pieces: [pc(elsie.id)] }, NOW).catalog;
  assert.equal(c.outfits[1].owner, 'elsie', 'editing keeps the owner');
  assert.throws(() => C.upsertOutfit(c, { id: 'outfitmix11', name: 'Mix', occasion: '', pieces: [pc(romy.id)], owner: 'elsie' }, NOW));
  assert.throws(() => C.upsertOutfit(c, { id: 'outfitmix12', name: 'Mix', occasion: '', pieces: [pc(elsie.id)] }, NOW));
  assert.equal(C.validateCatalog(c), true);
});
test('Elsie grouping: by age (size as written), then by category; unknown sizes last', () => {
  const mk = (id, size, cat) => ({ id, size, category: { value: cat } });
  const g = C.groupByAgeThenCategory([mk('a', '2Y', 'tops'), mk('b', '18-24M', 'bottoms'), mk('c', '12-18M', 'tops'), mk('d', '18M', 'bottoms'), mk('e', '', 'tops'), mk('f', '18-24M', 'tops')]);
  assert.deepEqual(g.map((x) => x.size), ['12-18M', '18M', '18-24M', '2Y', '']);
  assert.deepEqual(g[2].categories.map((k) => k.key), ['tops', 'bottoms']);
  assert.equal(g[4].label, 'Size not set');
  assert.equal(C.ageMonths('18-24M'), 18); assert.equal(C.ageMonths('2Y'), 24); assert.equal(C.ageMonths(''), null);
});
test('bundle import: owner per item or per bundle sends Elsie items to Elsie; old bundles default to Romy', async () => {
  const r = rig();
  const layout = await r.drive.ensureLayout('test');
  const store = createStore({ drive: r.drive, layout, mode: 'test', now: () => NOW });
  await store.load();
  const f1 = photo(71), f2 = photo(72), f3 = photo(73);
  const byName = new Map([[f1.name, f1], [f2.name, f2], [f3.name, f3]]);
  let seq = 0;
  const run = createBundleImport({
    drive: r.drive, layout, store, mode: 'test', now: () => NOW, uuid: () => 'eid' + (++seq) + 'xxxxxx',
    sleep: async () => {},
    sha256: async (f) => sha256Hex(await f.arrayBuffer()),
    md5: async (f) => md5Hex(await f.arrayBuffer()),
    prepare: async () => ({ ok: true, blob: new Blob([new Uint8Array(40).fill(7)], { type: 'image/jpeg' }), sourceWidth: 800, sourceHeight: 1000 }),
    photoThumb: async () => new Blob([new Uint8Array(20).fill(8)], { type: 'image/jpeg' }),
  });
  await run({ schema: BUNDLE_SCHEMA, items: [{ seedKey: 'r-1', name: 'Romy top', category: 'tops', file: f1.name }] }, async (n) => byName.get(n));
  const elsieBundle = { schema: BUNDLE_SCHEMA, owner: 'elsie', items: [
    { seedKey: 'elsie-review-01', name: 'Bib blouse', size: '18-24M', category: 'tops', file: f2.name },
    { seedKey: 'elsie-review-02', name: 'Pants', size: '2Y', category: 'bottoms', file: f3.name, unconfirmed: ['size'] },
  ] };
  const res = await run(elsieBundle, async (n) => byName.get(n));
  assert.equal(res.added.length, 2);
  assert.ok(res.added.every((a) => a.owner === 'elsie'));
  const c = store.get();
  assert.equal(C.counts(c, 'all', 'romy').all, 1);
  assert.equal(C.counts(c, 'all', 'elsie').all, 2);
  assert.ok(!('owner' in c.items[0]));
  assert.deepEqual(c.items[2].unconfirmed, ['size']);
  assert.equal(c.items[1].view, 'original');
  const again = await run(elsieBundle, async (n) => byName.get(n));
  assert.equal(again.added.length, 0); assert.equal(again.skipped.length, 2);
  assert.throws(() => validateBundle({ schema: BUNDLE_SCHEMA, owner: 'bob', items: [] }));
  assert.equal(C.validateCatalog(store.get()), true);
});



test('photo update replaces display and thumb, keeps originals and outfits, skips unmatched and the other person', async () => {
  const r = rig();
  const layout = await r.drive.ensureLayout('test');
  const store = createStore({ drive: r.drive, layout, mode: 'test', now: () => NOW });
  await store.load();
  const f1 = photo(81), f2 = photo(82), f3 = photo(83);
  let seq = 0;
  const imp = createBundleImport({
    drive: r.drive, layout, store, mode: 'test', now: () => NOW, uuid: () => 'pid' + (++seq) + 'xxxxxx',
    sleep: async () => {},
    sha256: async (f) => sha256Hex(await f.arrayBuffer()),
    md5: async (f) => md5Hex(await f.arrayBuffer()),
    prepare: async () => ({ ok: true, blob: new Blob([new Uint8Array(40).fill(7)], { type: 'image/jpeg' }), sourceWidth: 800, sourceHeight: 1000 }),
    photoThumb: async () => new Blob([new Uint8Array(20).fill(8)], { type: 'image/jpeg' }),
  });
  await imp({ schema: BUNDLE_SCHEMA, items: [{ seedKey: 'romy-review-02', name: 'Tigger tee', category: 'tops', file: f1.name }] }, async (n) => new Map([[f1.name, f1]]).get(n));
  await imp({ schema: BUNDLE_SCHEMA, owner: 'elsie', items: [
    { seedKey: 'elsie-dec31-01', name: 'Dress', category: 'dresses', file: f2.name },
    { seedKey: 'elsie-dec31-24', name: 'Fall Floral', category: 'dresses', file: f3.name },
  ] }, async (n) => new Map([[f2.name, f2], [f3.name, f3]]).get(n));
  const jacket = photo(84);
  await store.apply((c) => C.addItem(c, recFor(40, { requestId: 'reqjacket1', itemId: 'itemjacket1', name: 'Denim jacket' }), NOW));
  const before = JSON.parse(JSON.stringify(store.get()));
  const elsie = before.items.find((x) => x.seedKey === 'elsie-dec31-01');
  const floral = before.items.find((x) => x.seedKey === 'elsie-dec31-24');
  const romy = before.items.find((x) => x.seedKey === 'romy-review-02');
  await store.apply((c) => C.upsertOutfit(c, { id: 'outfitkeep1', name: 'Keep', occasion: '', pieces: [{ itemId: romy.id, x: 0.5, y: 0.5, w: 0.3, rot: 0, z: 1 }] }, NOW));
  const outfitsBefore = JSON.stringify(store.get().outfits);
  const neu = photo(91), neu2 = photo(92);
  const byName = new Map([['new-dress.jpg', neu], ['jacket.jpg', neu2]]);
  let useq = 0;
  const run = createPhotoUpdate({
    drive: r.drive, layout, store, mode: 'test', now: () => NOW, uuid: () => 'upd' + (++useq) + 'xxxxxx',
    sha256: async (f) => sha256Hex(await f.arrayBuffer()),
    photoThumb: async () => new Blob([new Uint8Array(18).fill(3)], { type: 'image/jpeg' }),
  });
  const bundle = { schema: PHOTO_UPDATE_SCHEMA, owner: 'elsie', items: [
    { seedKey: 'elsie-dec31-01', file: 'new-dress.jpg' },
    { seedKey: 'elsie-dec31-99', file: 'new-dress.jpg' },
    { seedKey: 'romy-review-02', file: 'new-dress.jpg' },
    { itemId: 'itemjacket1', file: 'jacket.jpg' },
  ] };
  assert.equal(validatePhotoUpdate(bundle), true);
  const res = await run(bundle, async (n) => byName.get(n));
  assert.equal(res.updated.length, 1);
  assert.equal(res.updated[0].owner, 'elsie');
  assert.deepEqual(res.skipped.map((s) => s.reason).sort(), ['not_found', 'wrong_owner', 'wrong_owner']);
  const after = store.get();
  const e2 = after.items.find((x) => x.id === elsie.id);
  assert.notEqual(e2.files.display.id, elsie.files.display.id);
  assert.notEqual(e2.files.thumb.id, elsie.files.thumb.id);
  assert.deepEqual(e2.files.original, elsie.files.original);
  assert.equal(e2.photoHistory.length, 1);
  assert.equal(e2.photoHistory[0].display.id, elsie.files.display.id);
  assert.equal(e2.photoHistory[0].thumb.id, elsie.files.thumb.id);
  assert.equal(after.items.find((x) => x.id === floral.id).files.display.id, floral.files.display.id);
  assert.equal(after.items.find((x) => x.id === romy.id).files.display.id, romy.files.display.id);
  assert.equal(after.items.find((x) => x.id === 'itemjacket1').files.display.id, before.items.find((x) => x.id === 'itemjacket1').files.display.id);
  assert.equal(JSON.stringify(after.outfits), outfitsBefore);
  const oldDisp = await r.drive.getMeta(elsie.files.display.id);
  assert.ok(oldDisp && oldDisp.id === elsie.files.display.id, 'previous display file stays in Drive');
  const again = await run(bundle, async (n) => byName.get(n));
  assert.equal(again.updated.length, 0);
  assert.ok(again.skipped.some((s) => s.reason === 'already_updated'));
  const romyBundle = { schema: PHOTO_UPDATE_SCHEMA, owner: 'romy', items: [
    { seedKey: 'romy-review-02', file: 'new-dress.jpg' },
    { itemId: 'itemjacket1', file: 'jacket.jpg' },
    { seedKey: 'elsie-dec31-01', file: 'new-dress.jpg' },
  ] };
  const rr = await run(romyBundle, async (n) => byName.get(n));
  assert.equal(rr.updated.length, 2);
  assert.deepEqual(rr.skipped.map((s) => s.reason), ['wrong_owner']);
  const romyAfter = store.get().items.find((x) => x.id === romy.id);
  assert.deepEqual(romyAfter.files.original, romy.files.original);
  assert.equal(JSON.stringify(store.get().outfits), outfitsBefore);
  assert.equal(C.validateCatalog(store.get()), true);
  assert.throws(() => validatePhotoUpdate({ schema: PHOTO_UPDATE_SCHEMA, items: [{ file: 'x.jpg' }] }));
});



// ---------------- sizes v1.0.8 ----------------
const testFsSize = await import('node:fs');
const Z = await import('../js/core/sizes.js');
function sizeFixture() {
  let c = C.emptyCatalog('test', NOW);
  const rows = [
    [1, 'elsie', '12-18M', 'tops'], [2, 'elsie', '18-24M', 'tops'], [3, 'elsie', '12M', 'sweaters'],
    [4, 'elsie', '2T (1½-2Y)', 'dresses'], [5, 'elsie', '2Y', 'tops'], [6, 'elsie', '', 'tops'],
    [7, 'elsie', 'One size', 'accessories'], [8, 'romy', 'M', 'tops'], [9, 'romy', 'L', 'tops'],
    [10, 'romy', 'M', 'sweaters'], [11, 'romy', '', 'shoes'], [12, 'romy', '9', 'shoes'],
  ];
  for (const [n, owner, size, category] of rows) c = C.importItem(c, { ...recFor(n, { owner, view: 'original' }), name: 'Piece ' + n, size, category }, NOW).catalog;
  return c;
}
const sizeNames = (list) => list.map((x) => Number(x.name.split(' ')[1])).sort((a, b) => a - b);

test('sizes: legacy values read as one size; loading and unrelated edits do not migrate records', async () => {
  const r = rig(); const { store, layout } = await makeQueue(r);
  const fixture = sizeFixture();
  await store.apply((cc) => ({ catalog: { ...fixture, rev: cc.rev + 1 } }));
  const before = JSON.stringify(store.get());
  const reopened = createStore({ drive: r.drive, layout, mode: 'test', cache: memoryKV(), now: () => NOW });
  await reopened.load();
  assert.equal(JSON.stringify(reopened.get()), before);
  const first = reopened.get().items[0];
  assert.deepEqual(Z.itemSizes(first), ['12-18M']);
  assert.deepEqual(Z.itemSizes({ size: '' }), []);
  Z.availableSizeFilters(reopened.get().items, 'elsie');
  assert.equal(JSON.stringify(reopened.get()), before);
  const edited = C.editItem(reopened.get(), first.id, { brand: 'Test brand' }, NOW);
  assert.equal('sizes' in edited.item, false);
  assert.equal(edited.item.size, '12-18M');
});

test('sizes: save multiple sizes, keep legacy display string, deduplicate, clear and validate', () => {
  const c = sizeFixture(), before = JSON.stringify(c), id = c.items[0].id;
  const values = ['12-18M', '18-24M', '2T (1½-2Y)', '3T', 'Custom stretch size'];
  const r = C.editItem(c, id, { sizes: [...values, ' 3t '] }, NOW);
  assert.deepEqual(r.item.sizes, values);
  assert.equal(r.item.size, '12-18M · 18-24M · 2T (1½-2Y) · 3T · Custom stretch size');
  assert.ok(r.item.size.length > 40);
  assert.equal(JSON.stringify(c), before);
  assert.deepEqual(r.catalog.items.slice(1), c.items.slice(1));
  assert.deepEqual(r.catalog.outfits, c.outfits);
  assert.equal(C.validateCatalog(JSON.parse(JSON.stringify(r.catalog))), true);
  const legacy = C.editItem(r.catalog, id, { size: '2Y' }, NOW);
  assert.deepEqual(legacy.item.sizes, ['2Y']); assert.equal(legacy.item.size, '2Y');
  assert.deepEqual(Z.itemSizes({ ...r.item, size: '4T' }), ['4T']);
  const cleared = C.editItem(r.catalog, id, { sizes: [] }, NOW);
  assert.deepEqual(cleared.item.sizes, []); assert.equal(cleared.item.size, '');
  assert.deepEqual(Z.ageBuckets(cleared.item), [Z.OTHER_SIZE]);
  for (const bad of ['M', [''], [3], ['x'.repeat(41)], Array.from({ length: 31 }, (_, i) => String(i))]) assert.throws(() => C.editItem(c, id, { sizes: bad }, NOW));
  const imported = C.importItem(c, { ...recFor(20, { owner: 'elsie', view: 'original' }), name: 'Imported', sizes: ['6-12M', '12-18M'] }, NOW);
  assert.equal(imported.item.size, '6-12M · 12-18M');
  assert.ok(C.groupByAgeThenCategory(r.catalog.items.filter((x) => C.ownerOf(x) === 'elsie')).some((g) => g.label === 'Size ' + r.item.size && g.count === 1));
});

test('sizes: Elsie age buckets parse ranges, toddler sizes and boundaries', () => {
  const b = (size) => Z.ageBuckets({ size });
  assert.deepEqual(b('0-6M'), ['0-6M']);
  assert.deepEqual(b('12-18M'), ['12-18M']);
  assert.deepEqual(b('18-24M'), ['18-24M']);
  assert.deepEqual(b('12M'), ['6-12M', '12-18M']);
  assert.deepEqual(b('18M'), ['12-18M', '18-24M']);
  assert.deepEqual(b('18M (12-18M)'), ['12-18M', '18-24M']);
  assert.deepEqual(b('9–18 months'), ['6-12M', '12-18M']);
  for (const s of ['2T', '2Y', '2T (1½-2Y)', '24-36M']) assert.deepEqual(b(s), ['2T/2Y']);
  assert.deepEqual(b('3T'), ['3T+']);
  assert.deepEqual(b('3T+'), ['3T+']);
  assert.deepEqual(b('18M-2Y'), ['18-24M']);
  assert.deepEqual(b('Newborn'), ['0-6M']);
  assert.deepEqual(b('1Y'), ['12-18M', '18-24M']);
  assert.deepEqual(b('custom (12-18M)'), ['12-18M']);
  for (const s of ['', 'unknown', 'One size', 'M', '24-12M', '8']) assert.deepEqual(b(s), [Z.OTHER_SIZE]);
  assert.deepEqual(Z.ageBuckets({ size: '12-18M · Custom', sizes: ['12-18M', 'Custom'] }), ['12-18M', Z.OTHER_SIZE]);
});

test('sizes: age filter uses every size and combines with category (AND); sizes combine with OR', () => {
  let c = sizeFixture();
  c = C.editItem(c, c.items[0].id, { sizes: ['12-18M', '3T'] }, NOW).catalog;
  const q = (o) => sizeNames(C.query(c, { owner: 'elsie', ...o }));
  assert.deepEqual(q({ sizes: ['12-18M'] }), [1, 3]);
  assert.deepEqual(q({ sizes: ['3T+'] }), [1]);
  assert.deepEqual(q({ sizes: ['2T/2Y'] }), [4, 5]);
  assert.deepEqual(q({ sizes: ['12-18M', '18-24M'] }), [1, 2, 3]);
  assert.deepEqual(q({ category: 'tops', sizes: ['12-18M', '18-24M'] }), [1, 2]);
  assert.deepEqual(q({ category: 'sweaters', sizes: ['18-24M'] }), []);
  assert.deepEqual(q({ sizes: [Z.OTHER_SIZE] }), [6, 7]);
  assert.deepEqual(q({ sizes: [] }), [1, 2, 3, 4, 5, 6, 7]);
  assert.deepEqual(Z.availableSizeFilters(C.liveOwnedBy(c, 'elsie'), 'elsie').map((o) => o.label), ['6-12M', '12-18M', '18-24M', '2T/2Y', '3T+', 'Other']);
});

test('sizes: Romy filters come from her own items and all their sizes, combined with category', () => {
  let c = sizeFixture();
  c = C.editItem(c, c.items[9].id, { sizes: ['M', 'S'] }, NOW).catalog;
  c = C.editItem(c, c.items[7].id, { sizes: ['M'] }, NOW).catalog;
  const removed = C.markRemoved(c, c.items[11].id, NOW).catalog;
  assert.deepEqual(Z.availableSizeFilters(C.liveOwnedBy(removed, 'romy'), 'romy').map((o) => [o.label, o.count]), [['S', 1], ['M', 2], ['L', 1], ['Other', 1]]);
  const q = (o) => sizeNames(C.query(c, { owner: 'romy', ...o }));
  assert.deepEqual(q({ sizes: ['size:s'] }), [10]);
  assert.deepEqual(q({ sizes: ['size:m', 'size:l'] }), [8, 9, 10]);
  assert.deepEqual(q({ category: 'tops', sizes: ['size:m', 'size:l'] }), [8, 9]);
  assert.deepEqual(q({ category: 'sweaters', sizes: ['size:l'] }), []);
  assert.deepEqual(q({ sizes: [Z.OTHER_SIZE] }), [11]);
  assert.deepEqual(q({ text: 'S', sizes: ['size:s'] }), [10]);
  assert.deepEqual(Z.sizeChoices('romy').map((g) => g.label), ['Letters', 'Numeric', 'Shoes']);
});

test('sizes: item page More button uses an existing icon', () => {
  const appSrc = testFsSize.readFileSync(new URL('../js/app.js', import.meta.url), 'utf8');
  const uiSrc = testFsSize.readFileSync(new URL('../js/ui.js', import.meta.url), 'utf8');
  const m = appSrc.match(/id="more"[^\n]*?ICON\.(\w+)/);
  assert.ok(m);
  assert.match(uiSrc, new RegExp('^\\s*' + m[1] + ':', 'm'));
});



// ---------------- sets v1.0.9 ----------------
const ST = await import('../js/core/sets.js');
function setsFixture() {
  let c = C.emptyCatalog('test', NOW);
  const rows = [[1, 'elsie', 'elsie-dec31-03'], [2, 'elsie', 'elsie-dec31-04'], [3, 'elsie', 'elsie-dec31-10'], [4, 'romy', 'romy-review-14'], [5, 'romy', 'romy-review-15'], [6, 'elsie', 'elsie-dec31-05']];
  for (const [n, owner, seedKey] of rows) {
    c = C.importItem(c, { ...recFor(n, { owner, view: 'original' }), name: 'Piece ' + n, seedKey, category: 'tops' }, NOW).catalog;
  }
  return c;
}
const bySeed = (c, k) => c.items.find((x) => x.seedKey === k);

test('sets: old catalogs without sets stay valid and unchanged; adding a set never touches items or outfits', () => {
  const c = setsFixture(), before = JSON.stringify(c);
  assert.equal('sets' in c, false);
  assert.equal(C.validateCatalog(c), true);
  assert.deepEqual(ST.liveSets(c), []);
  const r = ST.addSet(c, { id: 'setaaaaaa1', seedKey: 'set-linen', name: 'Linen set', owner: 'elsie', itemIds: [bySeed(c, 'elsie-dec31-03').id, bySeed(c, 'elsie-dec31-04').id] }, NOW);
  assert.equal(JSON.stringify(c), before);
  assert.equal(JSON.stringify(r.catalog.items), JSON.stringify(c.items));
  assert.deepEqual(r.catalog.outfits, c.outfits);
  assert.equal(r.catalog.sets.length, 1);
  assert.equal(C.validateCatalog(JSON.parse(JSON.stringify(r.catalog))), true);
  assert.equal(ST.liveSets(r.catalog, 'elsie').length, 1);
  assert.equal(ST.liveSets(r.catalog, 'romy').length, 0);
  assert.equal(ST.setsForItem(r.catalog, bySeed(c, 'elsie-dec31-03').id).length, 1);
});

test('sets: duplicates skipped; mixed owners, unknown pieces and bad sets rejected', () => {
  const c = setsFixture();
  const ids = [bySeed(c, 'elsie-dec31-03').id, bySeed(c, 'elsie-dec31-04').id];
  const one = ST.addSet(c, { id: 'setaaaaaa1', seedKey: 'set-linen', name: 'Linen set', owner: 'elsie', itemIds: ids }, NOW).catalog;
  assert.equal(ST.addSet(one, { id: 'setaaaaaa2', seedKey: 'set-linen', name: 'Again', owner: 'elsie', itemIds: ids }, NOW).duplicate, true);
  assert.equal(ST.addSet(one, { id: 'setaaaaaa3', name: 'Same pieces', owner: 'elsie', itemIds: ids.slice().reverse() }, NOW).duplicate, true);
  assert.throws(() => ST.addSet(c, { id: 'setaaaaaa4', name: 'Mixed', owner: 'elsie', itemIds: [ids[0], bySeed(c, 'romy-review-14').id] }, NOW));
  assert.throws(() => ST.addSet(c, { id: 'setaaaaaa5', name: 'Unknown', owner: 'elsie', itemIds: [ids[0], 'nosuchitem'] }, NOW));
  assert.throws(() => ST.addSet(c, { id: 'setaaaaaa6', name: 'One', owner: 'elsie', itemIds: [ids[0]] }, NOW));
  const removedPiece = C.markRemoved(one, ids[1], NOW).catalog;
  assert.equal(ST.liveSets(removedPiece, 'elsie').length, 0);
  assert.equal(removedPiece.sets.length, 1);
  assert.equal(C.validateCatalog(removedPiece), true);
});

test('sets: closet-sets-v1 import matches seedKey or item id, uploads optional photo, re-run skips, items unchanged', async () => {
  const r = rig(); const { store, layout } = await makeQueue(r);
  await store.apply(() => ({ catalog: setsFixture() }));
  const itemsBefore = JSON.stringify(store.get().items), outfitsBefore = JSON.stringify(store.get().outfits);
  const run = ST.createSetsImport({ drive: r.drive, layout, store, mode: 'test', now: () => NOW, uuid: () => crypto.randomUUID().replace(/-/g, ''),
    sha256: async (f) => sha256Hex(new Uint8Array(await f.arrayBuffer())), photoThumb: async () => new Blob([new Uint8Array(25).fill(5)], { type: 'image/jpeg' }) });
  const photoFile = photo(77);
  const bundle = { schema: ST.SETS_SCHEMA, sets: [
    { seedKey: 'set-daisy', name: 'Daisy set', owner: 'elsie', items: [{ seedKey: 'elsie-dec31-10' }, { seedKey: 'elsie-dec31-03' }], file: 'daisy.jpg' },
    { seedKey: 'set-pact', name: 'Pact set', owner: 'romy', items: [{ seedKey: 'romy-review-14' }, { itemId: bySeed(store.get(), 'romy-review-15').id }] },
    { seedKey: 'set-bad', name: 'Wrong owner', owner: 'romy', items: [{ seedKey: 'elsie-dec31-04' }, { seedKey: 'romy-review-14' }] },
    { seedKey: 'set-missing', name: 'Missing', owner: 'elsie', items: [{ seedKey: 'nope' }, { seedKey: 'elsie-dec31-04' }] },
  ] };
  const res = await run(bundle, async (n) => (n === 'daisy.jpg' ? photoFile : null));
  assert.equal(res.added.length, 2); assert.equal(res.failed.length, 0);
  assert.deepEqual(res.skipped.map((s) => s.reason), ['elsie-dec31-04 wrong_owner', 'nope not_found']);
  const daisy = store.get().sets.find((s) => s.seedKey === 'set-daisy');
  assert.ok(daisy.photo && daisy.photo.original.id && daisy.photo.thumb.id);
  assert.equal(store.get().sets.find((s) => s.seedKey === 'set-pact').photo, undefined);
  assert.equal(JSON.stringify(store.get().items), itemsBefore);
  assert.equal(JSON.stringify(store.get().outfits), outfitsBefore);
  const again = await run(bundle, async () => photoFile);
  assert.equal(again.added.length, 0);
  assert.equal(again.skipped.filter((s) => s.reason === 'already_added').length, 2);
  assert.equal(store.get().sets.length, 2);
  assert.equal(C.validateCatalog(store.get()), true);
  assert.throws(() => ST.validateSetsBundle({ schema: 'closet-import-v1', sets: [] }));
  assert.equal(r.mock.violations.length, 0);
});

for (const [name, fn] of tests) {
  try { await fn(); pass++; console.log('ok   ' + name); } catch (e) { failN++; console.log('FAIL ' + name + '\n     ' + (e && e.stack || e).split('\n').slice(0, 4).join('\n     ')); }
}
console.log(`\n${pass} passed, ${failN} failed`);
process.exit(failN ? 1 : 0);
