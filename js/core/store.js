// Catalog persistence: one JSON file in the app's Drive folder is authoritative; a copy is cached on the device.
// Writes are optimistic: before each write the Drive file's `version` is compared with the version we last read.
// If something else changed it (another device/tab), the remote catalog is re-read and the SAME pure operation is
// re-applied to it, so no edit is silently lost and no item is duplicated (request-ID ledger).
import { emptyCatalog, validateCatalog, CatalogError } from './catalog.js';
export const CATALOG_NAME = 'closet-catalog.json';

export function createStore({ drive, layout, mode, cache, now = () => new Date().toISOString() }) {
  let catalog = null, fileId = null, version = null, blocked = false, listeners = new Set(), chain = Promise.resolve();
  const emit = () => listeners.forEach((f) => { try { f(catalog); } catch (e) {} });
  const itemCount = (j) => (j && Array.isArray(j.items) ? j.items.length : 0);
  // Every catalog file in the root folder: tagged ones plus any named closet-catalog.json. If there are several (e.g. an
  // empty duplicate), the one with the most items wins, oldest on a tie, so an empty copy never hides the real closet.
  async function readRemote() {
    const tagged = await drive.findByProps({ closetApp: 'catalog-v1', closetMode: mode }, layout.rootId);
    const named = drive.findByName ? await drive.findByName(CATALOG_NAME, layout.rootId) : [];
    const all = new Map(); for (const f of [...tagged, ...named]) if (!f.mimeType || f.mimeType !== 'application/vnd.google-apps.folder') all.set(f.id, f);
    const found = [...all.values()].sort((a, b) => ((a.createdTime || a.modifiedTime) < (b.createdTime || b.modifiedTime) ? -1 : 1));
    if (!found.length) return null;
    const parsed = [];
    for (const f of found) {
      const blob = await drive.download(f.id);
      const json = JSON.parse(await blob.text());
      validateCatalog(json);
      if (json.mode !== mode) { if (found.length === 1) throw new CatalogError('bad_catalog', 'Catalog belongs to a different mode.'); continue; }
      parsed.push({ file: f, json });
    }
    if (!parsed.length) throw new CatalogError('bad_catalog', 'Catalog belongs to a different mode.');
    let best = parsed[0];
    for (const p of parsed) if (itemCount(p.json) > itemCount(best.json)) best = p;
    return best;
  }
  async function load() {
    const cached = cache && (await cache.get('catalog:' + mode));
    if (cached && !catalog) { try { validateCatalog(cached.json); catalog = cached.json; emit(); } catch (e) {} }
    const cachedItems = catalog ? itemCount(catalog) : 0;
    const r = await readRemote();
    if (r) {
      // Guard: never let an empty catalog in Drive replace a non-empty copy saved on this device. Keep showing the
      // device copy and refuse writes until the closet is checked, instead of silently showing an empty closet.
      if (itemCount(r.json) === 0 && cachedItems > 0) { blocked = true; emit(); return catalog; }
      fileId = r.file.id; version = r.file.version; catalog = r.json;
    }
    else if (cachedItems > 0) {
      // Guard: the catalog file was not found, but this device has a non-empty copy. Do NOT create a new empty catalog.
      blocked = true; emit(); return catalog;
    }
    else {
      const c = emptyCatalog(mode, now());
      const f = await drive.createSmall({ name: CATALOG_NAME, mimeType: 'application/json', parents: [layout.rootId], appProperties: { closetApp: 'catalog-v1', closetMode: mode } }, new Blob([JSON.stringify(c)], { type: 'application/json' }));
      fileId = f.id; version = f.version; catalog = c;
    }
    cache && (await cache.set('catalog:' + mode, { json: catalog, version }));
    emit(); return catalog;
  }
  // op: (catalog) => {catalog, ...result}. Serialized; retried on remote change.
  function apply(op) {
    const run = async () => {
      if (blocked || !fileId) throw new CatalogError('catalog_guard', 'Your closet could not be matched with its saved copy in Drive, so changes are paused to protect it. Nothing was overwritten.');
      for (let attempt = 0; attempt < 4; attempt++) {
        const meta = await drive.getMeta(fileId, 'id,version');
        if (String(meta.version) !== String(version)) {
          const r = await readRemote();
          if (!r) throw new CatalogError('catalog_missing', 'The closet catalog file is missing from Drive.');
          fileId = r.file.id; version = r.file.version; catalog = r.json;
        }
        const res = op(catalog);
        if (res.catalog === catalog) return res; // no change (e.g. duplicate)
        if (itemCount(catalog) > 0 && itemCount(res.catalog) === 0) throw new CatalogError('catalog_guard', 'This change would empty the closet catalog, so it was not saved.');
        validateCatalog(res.catalog);
        const f = await drive.updateJson(fileId, res.catalog);
        version = f.version; catalog = res.catalog;
        cache && (await cache.set('catalog:' + mode, { json: catalog, version }));
        emit(); return res;
      }
      throw new CatalogError('busy', 'The closet was changed somewhere else several times; try again.');
    };
    const p = chain.then(run, run); chain = p.catch(() => {}); return p;
  }
  return { load, apply, get: () => catalog, onChange: (f) => (listeners.add(f), () => listeners.delete(f)), get fileId() { return fileId; }, isBlocked: () => blocked };
}
