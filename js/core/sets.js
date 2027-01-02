// Sets: non-destructive grouping of items that were bought together. Items stay separate records.
// A catalog without "sets" (everything saved before v1.0.9) simply has no sets; nothing is added on load.
import { CatalogError, normalizeOwner, ownerOf } from './catalog.js';

export const SETS_SCHEMA = 'closet-sets-v1';
const ID = /^[A-Za-z0-9_-]{6,80}$/;
const SHA = /^[0-9a-f]{64}$/;
const fail = (code, msg) => { throw new CatalogError(code, msg); };
const clone = (x) => JSON.parse(JSON.stringify(x));

export const setsOf = (c) => (c && Array.isArray(c.sets) ? c.sets : []);
export const setOwner = (s) => (s && s.owner === 'elsie' ? 'elsie' : 'romy');

function validatePhotoRef(f, role) {
  if (!f || typeof f !== 'object' || typeof f.id !== 'string' || !f.id) fail('bad_set', 'Set photo ' + role + ' missing.');
  if (!(Number.isInteger(f.size) && f.size > 0)) fail('bad_set', 'Set photo ' + role + ' size invalid.');
}
export function validateSets(c) {
  if (!('sets' in c)) return true;
  if (!Array.isArray(c.sets)) fail('bad_catalog', 'Sets list invalid.');
  const ids = new Set(c.items.map((x) => x.id)), seen = new Set(), keys = new Set();
  for (const s of c.sets) {
    if (!s || !ID.test(s.id || '')) fail('bad_set', 'Set id invalid.');
    if (seen.has(s.id)) fail('bad_catalog', 'Duplicate set id.');
    seen.add(s.id);
    if (typeof s.name !== 'string' || !s.name.trim() || s.name.length > 120) fail('bad_set', 'Set needs a name.');
    if ('owner' in s && !['romy', 'elsie'].includes(s.owner)) fail('bad_set', 'Set owner invalid.');
    if (typeof s.removed !== 'boolean') fail('bad_set', 'Set removed flag missing.');
    if (!Array.isArray(s.itemIds) || s.itemIds.length < 2 || s.itemIds.length > 12) fail('bad_set', 'A set needs 2 to 12 pieces.');
    if (new Set(s.itemIds).size !== s.itemIds.length) fail('bad_set', 'A piece can appear only once in a set.');
    for (const id of s.itemIds) {
      const it = c.items.find((x) => x.id === id);
      if (!it || !ids.has(id)) fail('bad_set', 'Set piece refers to an unknown item.');
      if (ownerOf(it) !== setOwner(s)) fail('bad_set', 'A set can only group pieces from the same closet.');
    }
    if (s.seedKey != null) {
      if (typeof s.seedKey !== 'string' || s.seedKey.length > 160) fail('bad_set', 'Set seedKey invalid.');
      if (keys.has(s.seedKey)) fail('bad_catalog', 'Duplicate set seedKey.');
      keys.add(s.seedKey);
    }
    if (s.photo != null) {
      validatePhotoRef(s.photo.original, 'original');
      if (!SHA.test(s.photo.original.sha256 || '')) fail('bad_set', 'Set photo SHA-256 missing.');
      validatePhotoRef(s.photo.thumb, 'thumb');
    }
  }
  return true;
}

// Live sets of one person, with their live pieces (removed pieces drop out; a set with fewer than 2 live pieces is hidden).
export function liveSets(c, owner = 'all') {
  return setsOf(c).filter((s) => !s.removed && (owner === 'all' || setOwner(s) === owner))
    .map((s) => ({ set: s, pieces: s.itemIds.map((id) => c.items.find((x) => x.id === id)).filter((x) => x && !x.removed) }))
    .filter((x) => x.pieces.length >= 2);
}
export function setsForItem(c, itemId) {
  return liveSets(c).filter((x) => x.pieces.some((p) => p.id === itemId)).map((x) => x.set);
}

const sameIds = (a, b) => a.length === b.length && [...a].sort().join('|') === [...b].sort().join('|');

// Adds one set record. Existing sets (same seedKey, or same owner and same pieces) are left untouched.
// rec: {id, seedKey?, name, owner?, itemIds, photo?}
export function addSet(cat, rec, now) {
  const owner = normalizeOwner(rec.owner);
  const existing = setsOf(cat).find((s) => (rec.seedKey && s.seedKey === rec.seedKey) || (setOwner(s) === owner && sameIds(s.itemIds, rec.itemIds)));
  if (existing) return { catalog: cat, set: existing, duplicate: true };
  const c = clone(cat);
  const set = { id: rec.id, name: String(rec.name || '').trim().slice(0, 120), removed: false, itemIds: rec.itemIds.slice(), createdAt: now, updatedAt: now };
  if (owner === 'elsie') set.owner = 'elsie';
  if (rec.seedKey) set.seedKey = String(rec.seedKey).slice(0, 160);
  if (rec.photo) set.photo = clone(rec.photo);
  if (!Array.isArray(c.sets)) c.sets = [];
  c.sets.push(set);
  c.rev += 1; c.updatedAt = now;
  validateSets(c);
  return { catalog: c, set, duplicate: false };
}

export function validateSetsBundle(bundle) {
  if (!bundle || bundle.schema !== SETS_SCHEMA || !Array.isArray(bundle.sets)) fail('bad_bundle', 'Not a closet sets bundle.');
  const seen = new Set();
  for (const s of bundle.sets) {
    if (!s || typeof s !== 'object') fail('bad_bundle', 'Set entry invalid.');
    if (typeof s.name !== 'string' || !s.name.trim()) fail('bad_bundle', 'Set entry needs a name.');
    normalizeOwner(s.owner);
    if (!Array.isArray(s.items) || s.items.length < 2) fail('bad_bundle', 'Set entry needs at least 2 pieces: ' + s.name);
    for (const p of s.items) if (!p || (typeof p !== 'object') || !(typeof p.seedKey === 'string' && p.seedKey) && !(typeof p.itemId === 'string' && p.itemId)) fail('bad_bundle', 'Each set piece needs a seedKey or itemId: ' + s.name);
    if (s.file != null && (typeof s.file !== 'string' || !s.file.trim())) fail('bad_bundle', 'Set photo filename invalid: ' + s.name);
    if (s.seedKey) { if (seen.has(s.seedKey)) fail('bad_bundle', 'Duplicate set seedKey: ' + s.seedKey); seen.add(s.seedKey); }
  }
  return true;
}

export function createSetsImport(d) {
  const { drive, layout, store, mode, now, uuid } = d;
  const props = (reqId, role) => ({ closetApp: 'file-v1', closetMode: mode, closetRequestId: reqId, closetRole: role });

  function matchPiece(c, p, owner) {
    const live = c.items.filter((x) => !x.removed);
    const hits = p.itemId ? live.filter((x) => x.id === p.itemId) : live.filter((x) => x.seedKey && x.seedKey === p.seedKey);
    if (!hits.length) return { why: 'not_found' };
    const owned = hits.filter((x) => ownerOf(x) === owner);
    if (!owned.length) return { why: 'wrong_owner' };
    if (owned.length > 1) return { why: 'ambiguous' };
    return { item: owned[0] };
  }

  return async function run(bundle, getFile, onStatus) {
    validateSetsBundle(bundle);
    const added = [], skipped = [], failed = [];
    const total = bundle.sets.length;
    for (let i = 0; i < total; i++) {
      const s = bundle.sets[i];
      const owner = normalizeOwner(s.owner);
      const c0 = store.get();
      if (s.seedKey && setsOf(c0).some((x) => x.seedKey === s.seedKey)) { skipped.push({ name: s.name, reason: 'already_added' }); continue; }
      const ids = []; let bad = null;
      for (const p of s.items) {
        const m = matchPiece(c0, p, owner);
        if (!m.item) { bad = (p.seedKey || p.itemId) + ' ' + m.why; break; }
        if (!ids.includes(m.item.id)) ids.push(m.item.id);
      }
      if (bad) { skipped.push({ name: s.name, reason: bad }); continue; }
      if (ids.length < 2) { skipped.push({ name: s.name, reason: 'fewer_than_2_pieces' }); continue; }
      if (setsOf(c0).some((x) => setOwner(x) === owner && sameIds(x.itemIds, ids))) { skipped.push({ name: s.name, reason: 'already_added' }); continue; }
      onStatus && onStatus('Adding set ' + (i + 1) + ' of ' + total + ': ' + s.name, i / total);
      try {
        let photo = null;
        if (s.file) {
          const file = await getFile(s.file);
          if (!file || !file.size) throw new Error('Set photo missing: ' + s.file);
          const sha256 = await d.sha256(file);
          const requestId = uuid();
          const nm = String(file.name || s.file).replace(/\.[^.]{1,6}$/, '').slice(0, 80) || 'set';
          const mime = file.type || 'image/jpeg';
          const orig = await drive.createSmall({ name: nm + ' (set photo).jpg', mimeType: mime, parents: [layout.display], appProperties: { ...props(requestId, 'set-photo'), closetSha256: sha256 } }, file);
          const thumbBlob = await d.photoThumb(file);
          const thumb = await drive.createSmall({ name: nm + '.set-thumb.jpg', mimeType: thumbBlob.type || 'image/jpeg', parents: [layout.thumbs], appProperties: props(requestId, 'set-thumb') }, thumbBlob);
          photo = { original: { id: orig.id, size: file.size, mimeType: mime, sha256 }, thumb: { id: thumb.id, size: thumbBlob.size, mimeType: thumbBlob.type || 'image/jpeg' }, file: s.file };
        }
        const rec = { id: uuid(), seedKey: s.seedKey || null, name: s.name, owner, itemIds: ids, photo };
        const res = await store.apply((c) => addSet(c, rec, now()));
        if (res.duplicate) skipped.push({ name: s.name, reason: 'already_added' });
        else added.push({ name: res.set.name, id: res.set.id, owner, photo: !!photo });
      } catch (e) {
        failed.push({ name: s.name, error: String(e && e.message || e) });
      }
    }
    onStatus && onStatus('Done', 1);
    return { added, skipped, failed };
  };
}
