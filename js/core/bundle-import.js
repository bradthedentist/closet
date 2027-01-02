// Prepared-items bundle importer (schema closet-import-v1).
// Uploads each original photo unchanged (verified by SHA-256/MD5), saves a downsized display JPEG and JPEG thumbnail
// (no cutouts), and commits each item with its prepared metadata (name, brand, size, fabric, notes, category, status).
// Idempotent by seedKey and original SHA-256, so re-running never creates duplicate items or duplicate originals.
import { importItem, findLiveBySha, CatalogError, normalizeOwner, ownerOf } from './catalog.js';
import { CATEGORIES } from './policy.js';
import { putDerivedFile, fileProps } from './import-queue.js';

export const BUNDLE_SCHEMA = 'closet-import-v1';
const baseName = (n) => String(n || 'photo').replace(/\.[^.]{1,6}$/, '').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').slice(0, 80) || 'photo';

// Person for a bundle item: item.owner (or item.wearer), else bundle.owner (or bundle.wearer), else Romy.
export function bundleItemOwner(bundle, it) {
  const v = it && (it.owner ?? it.wearer);
  return normalizeOwner(v ?? (bundle && (bundle.owner ?? bundle.wearer)));
}

export function validateBundle(bundle) {
  if (!bundle || bundle.schema !== BUNDLE_SCHEMA || !Array.isArray(bundle.items)) throw new CatalogError('bad_bundle', 'Not a closet import bundle.');
  normalizeOwner(bundle.owner ?? bundle.wearer);
  const seen = new Set();
  for (const it of bundle.items) {
    bundleItemOwner(bundle, it);
    if (!it || typeof it.name !== 'string' || !it.name.trim()) throw new CatalogError('bad_bundle', 'Bundle item needs a name.');
    if (typeof it.file !== 'string' || !it.file.trim()) throw new CatalogError('bad_bundle', 'Bundle item needs a photo filename: ' + it.name);
    if (it.seedKey) {
      if (seen.has(it.seedKey)) throw new CatalogError('bad_bundle', 'Duplicate seedKey: ' + it.seedKey);
      seen.add(it.seedKey);
    }
    if (it.category != null && !CATEGORIES.includes(it.category)) throw new CatalogError('bad_bundle', 'Unknown category: ' + it.category);
    if (it.status != null && it.status !== 'owned' && it.status !== 'considering') throw new CatalogError('bad_bundle', 'Invalid status: ' + it.status);
  }
  return true;
}

export function createBundleImport(d) {
  const { drive, layout, store, mode, now, uuid } = d;
  const props = (reqId, role) => fileProps(mode, reqId, role);

  async function verifyOriginal(file, sha256, uploaded) {
    for (let i = 0; i < 4; i++) {
      const m = await drive.getMeta(uploaded.id);
      if (Number(m.size) !== file.size) return { ok: false, why: 'size ' + m.size + ' != ' + file.size };
      if (m.sha256Checksum) return m.sha256Checksum.toLowerCase() === sha256 ? { ok: true, by: 'sha256', meta: m } : { ok: false, why: 'sha256 mismatch' };
      if (m.md5Checksum) { const md5 = await d.md5(file); return m.md5Checksum.toLowerCase() === md5 ? { ok: true, by: 'md5', meta: m, md5 } : { ok: false, why: 'md5 mismatch' }; }
      await d.sleep(500 * (i + 1));
    }
    const m = await drive.getMeta(uploaded.id);
    return { ok: true, by: 'size_only', meta: m };
  }

  return async function run(bundle, getFile, onStatus) {
    validateBundle(bundle);
    const added = [], skipped = [], failed = [];
    const total = bundle.items.length;
    for (let i = 0; i < total; i++) {
      const s = bundle.items[i];
      const c0 = store.get();
      const owner = bundleItemOwner(bundle, s);
      if (s.seedKey && c0.items.some((x) => !x.removed && x.seedKey === s.seedKey && ownerOf(x) === owner)) {
        skipped.push({ name: s.name, reason: 'already_imported' });
        continue;
      }
      onStatus && onStatus('Importing ' + (i + 1) + ' of ' + total + ': ' + s.name, i / total);
      try {
        const file = await getFile(s.file);
        if (!file || !file.size) throw new Error('Photo file missing or empty: ' + s.file);
        const sha256 = await d.sha256(file);
        const dupPhoto = findLiveBySha(store.get(), sha256);
        if (dupPhoto && ownerOf(dupPhoto) === owner) {
          skipped.push({ name: s.name, reason: 'same_photo' });
          continue;
        }
        const requestId = uuid(), itemId = uuid();
        const prep = await d.prepare(file);
        const origMeta = { name: file.name || s.file, mimeType: file.type || 'application/octet-stream', parents: [layout.originals], appProperties: { ...props(requestId, 'original'), closetSha256: sha256 } };
        const uploaded = await drive.resumable({ meta: origMeta, blob: file });
        const v = await verifyOriginal(file, sha256, uploaded);
        if (!v.ok) {
          try { await drive.move(uploaded.id, layout.removed, layout.originals); } catch (e) {}
          throw new Error('Saved original did not match (' + v.why + ')');
        }
        const files = {
          original: { id: uploaded.id, name: v.meta.name || file.name || s.file, size: file.size, mimeType: v.meta.mimeType || file.type || '', sha256, md5: v.md5 || (v.meta.md5Checksum || null), verifiedBy: v.by }
        };
        const nm = baseName(file.name || s.file);
        if (prep && prep.ok) {
          files.display = await putDerivedFile(drive, props(requestId, 'display'), layout.display, nm + ' (downsized display copy).jpg', prep.blob);
          files.thumb = await putDerivedFile(drive, props(requestId, 'thumb'), layout.thumbs, nm + '.thumb.jpg', await d.photoThumb(prep.blob));
        }
        const res = await store.apply((c) => importItem(c, {
          requestId, itemId, status: s.status || 'owned',
          name: s.name, brand: s.brand || '', size: s.size || '', ...('sizes' in s ? { sizes: s.sizes } : {}), fabric: s.fabric || '', notes: s.notes || '',
          category: s.category || null, seedKey: s.seedKey || null, owner,
          unconfirmed: Array.isArray(s.unconfirmed) ? s.unconfirmed : null,
          files,
          source: { filename: file.name || s.file, width: prep && prep.sourceWidth || null, height: prep && prep.sourceHeight || null, mimeType: file.type || '' }
        }, now()));
        if (res.duplicate) skipped.push({ name: s.name, reason: res.reason });
        else added.push({ name: s.name, id: res.item.id, owner });
      } catch (e) {
        failed.push({ name: s.name, error: String(e && e.message || e) });
      }
    }
    onStatus && onStatus('Done', 1);
    return { added, skipped, failed };
  };
}
