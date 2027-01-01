// Photo replacement import (schema closet-photo-update-v1).
// For each entry, finds one live item by seedKey, or by itemId (for an item with no seedKey), and makes the new photo
// that item's display photo and thumbnail. The stored original file reference is never changed, and the previous
// display and thumbnail files stay in Drive and are recorded on the item (photoHistory). Nothing is deleted or moved.
// Unmatched, ambiguous, wrong-owner and already-applied entries are skipped and reported. Outfits are never touched.
import { CatalogError, normalizeOwner, ownerOf, validateCatalog } from './catalog.js';
import { fileProps } from './import-queue.js';

export const PHOTO_UPDATE_SCHEMA = 'closet-photo-update-v1';

export function validatePhotoUpdate(bundle) {
  if (!bundle || bundle.schema !== PHOTO_UPDATE_SCHEMA || !Array.isArray(bundle.items)) throw new CatalogError('bad_bundle', 'Not a closet photo-update bundle.');
  if (bundle.owner != null || bundle.wearer != null) normalizeOwner(bundle.owner ?? bundle.wearer);
  const seen = new Set();
  for (const it of bundle.items) {
    if (!it || typeof it !== 'object') throw new CatalogError('bad_bundle', 'Photo-update entry invalid.');
    if (it.owner != null) normalizeOwner(it.owner);
    const key = it.itemId || it.seedKey;
    if (!key || typeof key !== 'string') throw new CatalogError('bad_bundle', 'Photo-update entry needs a seedKey or itemId.');
    if (typeof it.file !== 'string' || !it.file.trim()) throw new CatalogError('bad_bundle', 'Photo-update entry needs a photo filename: ' + key);
    if (seen.has(key)) throw new CatalogError('bad_bundle', 'Duplicate entry: ' + key);
    seen.add(key);
  }
  return true;
}

const label = (s) => s.name || s.seedKey || s.itemId || s.file;

export function createPhotoUpdate(d) {
  const { drive, layout, store, mode, now, uuid } = d;
  const props = (reqId, role) => fileProps(mode, reqId, role);

  function findTarget(c, bundle, s) {
    const live = c.items.filter((x) => !x.removed);
    let hits = s.itemId ? live.filter((x) => x.id === s.itemId) : live.filter((x) => x.seedKey && x.seedKey === s.seedKey);
    if (!hits.length) return { skip: 'not_found' };
    const want = s.owner ?? bundle.owner ?? bundle.wearer;
    if (want != null) {
      const owner = normalizeOwner(want);
      const owned = hits.filter((x) => ownerOf(x) === owner);
      if (!owned.length) return { skip: 'wrong_owner' };
      hits = owned;
    }
    if (hits.length > 1) return { skip: 'ambiguous' };
    return { item: hits[0] };
  }

  return async function run(bundle, getFile, onStatus) {
    validatePhotoUpdate(bundle);
    const updated = [], skipped = [], failed = [];
    const total = bundle.items.length;
    for (let i = 0; i < total; i++) {
      const s = bundle.items[i];
      const t = findTarget(store.get(), bundle, s);
      if (!t.item) { skipped.push({ name: label(s), key: s.itemId || s.seedKey, reason: t.skip }); continue; }
      onStatus && onStatus('Replacing photo ' + (i + 1) + ' of ' + total + ': ' + t.item.name, i / total);
      try {
        const file = await getFile(s.file);
        if (!file || !file.size) throw new Error('Photo file missing or empty: ' + s.file);
        const sha256 = await d.sha256(file);
        if (t.item.photoUpdate && t.item.photoUpdate.sha256 === sha256) {
          skipped.push({ name: t.item.name, key: s.itemId || s.seedKey, reason: 'already_updated' });
          continue;
        }
        const requestId = uuid();
        const nm = String(file.name || s.file).replace(/\.[^.]{1,6}$/, '').slice(0, 80) || 'photo';
        const mime = file.type || 'image/jpeg';
        const disp = await drive.createSmall({ name: nm + ' (replacement display).jpg', mimeType: mime, parents: [layout.display], appProperties: { ...props(requestId, 'display'), closetSha256: sha256 } }, file);
        const thumbBlob = await d.photoThumb(file);
        const thumb = await drive.createSmall({ name: nm + '.thumb.jpg', mimeType: thumbBlob.type || 'image/jpeg', parents: [layout.thumbs], appProperties: props(requestId, 'thumb') }, thumbBlob);
        const newDisplay = { id: disp.id, size: file.size, mimeType: mime };
        const newThumb = { id: thumb.id, size: thumbBlob.size, mimeType: thumbBlob.type || 'image/jpeg' };
        const targetId = t.item.id;
        const res = await store.apply((c) => {
          const next = JSON.parse(JSON.stringify(c));
          const it = next.items.find((x) => x.id === targetId && !x.removed);
          if (!it) return { catalog: c, missing: true };
          const prev = { at: now(), display: it.files.display || null, thumb: it.files.thumb || null };
          it.photoHistory = Array.isArray(it.photoHistory) ? it.photoHistory.concat([prev]) : [prev];
          it.files = { ...it.files, display: newDisplay, thumb: newThumb };
          it.photoUpdate = { sha256, at: now(), file: s.file };
          it.updatedAt = now();
          next.rev += 1; next.updatedAt = now();
          validateCatalog(next);
          return { catalog: next, item: it };
        });
        if (res.missing) skipped.push({ name: label(s), key: s.itemId || s.seedKey, reason: 'not_found' });
        else updated.push({ name: res.item.name, id: targetId, owner: ownerOf(res.item) });
      } catch (e) {
        failed.push({ name: label(s), error: String(e && e.message || e) });
      }
    }
    onStatus && onStatus('Done', 1);
    return { updated, skipped, failed };
  };
}
