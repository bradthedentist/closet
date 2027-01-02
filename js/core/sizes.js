// Sizes and size filters. Pure read helpers: nothing here writes or migrates catalog records.
export const SIZE_SEP = ' · ';
export const MAX_SIZE_LENGTH = 40;
export const MAX_SIZES = 30;
export const MAX_JOINED_SIZE = MAX_SIZES * MAX_SIZE_LENGTH + (MAX_SIZES - 1) * SIZE_SEP.length;
export const OTHER_SIZE = '__other';

export const AGE_BUCKETS = Object.freeze([
  { key: '0-6M', min: 0, max: 6 },
  { key: '6-12M', min: 6, max: 12 },
  { key: '12-18M', min: 12, max: 18 },
  { key: '18-24M', min: 18, max: 24 },
  { key: '2T/2Y', min: 24, max: 36 },
  { key: '3T+', min: 36, max: Infinity },
]);

export const sizeKey = (s) => String(s == null ? '' : s).trim().replace(/\s+/g, ' ').toLowerCase();

export function cleanSizes(list) {
  const out = [], seen = new Set();
  for (const v of list) {
    const s = typeof v === 'number' ? String(v) : typeof v === 'string' ? v.trim() : '';
    if (!s) continue;
    const k = sizeKey(s);
    if (!seen.has(k)) { seen.add(k); out.push(s); }
  }
  return out;
}

// Old items are read as a one-element list. If an older app version later changed the legacy string,
// that changed string wins (the array is then stale).
export function itemSizes(it) {
  if (!it) return [];
  const legacy = typeof it.size === 'string' ? it.size : '';
  if (Array.isArray(it.sizes) && legacy === it.sizes.join(SIZE_SEP)) return it.sizes.slice();
  return legacy.trim() ? [legacy.trim()] : [];
}
export const sizeText = (it) => itemSizes(it).join(SIZE_SEP);

const FRACTIONS = { '½': 0.5, '¼': 0.25, '¾': 0.75 };
function normalizeAge(v) {
  let s = String(v == null ? '' : v).toUpperCase().trim();
  s = s.replace(/(\d*)\s*([½¼¾])/g, (_, n, f) => String(Number(n || 0) + FRACTIONS[f]));
  s = s.replace(/(\d+)\s+(\d+)\/(\d+)/g, (_, n, a, b) => Number(b) ? String(Number(n) + Number(a) / Number(b)) : _);
  s = s.replace(/(\d+)\/(\d+)/g, (whole, a, b) => Number(b) ? String(Number(a) / Number(b)) : whole);
  return s.replace(/[–—−]/g, '-').replace(/\s+TO\s+/g, '-').replace(/^SIZE\s*:?\s*/, '');
}
function parseSimpleAge(v) {
  const s = normalizeAge(v).replace(/\s+/g, '');
  if (!s) return null;
  if (/^(NEWBORN|NB)$/.test(s)) return { min: 0, max: 0 };
  const unit = (u) => /^(M|MO|MOS|MONTH|MONTHS)$/.test(u) ? 1 : 12;
  const m = s.match(/^(\d+(?:\.\d+)?)(M|MO|MOS|MONTHS?|Y|YRS?|YEARS?|T)?(?:-(\d+(?:\.\d+)?)(M|MO|MOS|MONTHS?|Y|YRS?|YEARS?|T)|\+)?$/);
  if (!m) return null;
  if (s.endsWith('+')) {
    return m[2] && unit(m[2]) === 12 && Number(m[1]) >= 3 ? { min: Number(m[1]) * 12, max: Infinity } : null;
  }
  if (m[3] != null) {
    const a = Number(m[1]) * unit(m[2] || m[4]), b = Number(m[3]) * unit(m[4]);
    return a <= b ? { min: a, max: b } : null;
  }
  if (!m[2]) return null;
  const n = Number(m[1]), a = n * unit(m[2]);
  // A whole toddler/year size (2T, 2Y) covers that year; a fractional year is a single age.
  if (unit(m[2]) === 12 && Number.isInteger(n) && n >= 1) return { min: a, max: a + 12 };
  return { min: a, max: a };
}

// The main label decides the age. A parenthetical age is used only when the main label is not readable.
export function parseAge(v) {
  const s = normalizeAge(v);
  const p = s.match(/^(.*?)\s*\(([^()]*)\)\s*$/);
  if (p) return parseSimpleAge(p[1]) || parseSimpleAge(p[2]);
  return parseSimpleAge(s);
}

// Ranges match only when they share more than an endpoint (12-18M does not match 18-24M).
// A single age on a shared boundary matches both neighbors (12M matches 6-12M and 12-18M).
export function overlapsBucket(age, bucket) {
  if (!age) return false;
  if (age.min === age.max) return age.min >= bucket.min && age.min <= bucket.max;
  return age.min < bucket.max && age.max > bucket.min;
}
export function ageBuckets(it) {
  const out = new Set();
  const sizes = itemSizes(it);
  if (!sizes.length) out.add(OTHER_SIZE);
  for (const s of sizes) {
    const age = parseAge(s);
    const found = AGE_BUCKETS.filter((b) => overlapsBucket(age, b));
    if (!found.length) out.add(OTHER_SIZE);
    for (const b of found) out.add(b.key);
  }
  return [...out];
}
export function sizeFilterKeys(it, owner) {
  if (owner === 'elsie') return ageBuckets(it);
  const sizes = itemSizes(it);
  return sizes.length ? sizes.map((s) => 'size:' + sizeKey(s)) : [OTHER_SIZE];
}

function letterRank(s) {
  const groups = [['XXS'], ['XS'], ['S', 'SMALL'], ['M', 'MEDIUM'], ['L', 'LARGE'], ['XL'], ['XXL', '2XL'], ['XXXL', '3XL']];
  const base = s.toUpperCase().replace(/\s*\(.*\)\s*$/, '').trim();
  return groups.findIndex((g) => g.includes(base));
}
function adultOrder(s) {
  const l = letterRank(s);
  if (l >= 0) return [0, l];
  if (/^\d+(?:\.\d+)?$/.test(s.trim())) return [1, Number(s)];
  const shoe = s.toUpperCase().match(/(?:^|\s)(?:US\s*)(\d+(?:\.\d+)?)(?:\s|$)|SHOE/);
  if (shoe && shoe[1]) return [2, Number(shoe[1])];
  return [3, 0];
}

// Chips come only from the sizes present in this person's items (plus any selected chip, so it can be cleared).
export function availableSizeFilters(items, owner, selected = []) {
  const map = new Map();
  for (const it of items) {
    for (const k of sizeFilterKeys(it, owner)) {
      if (!map.has(k)) {
        let label = k === OTHER_SIZE ? 'Other' : k;
        if (owner !== 'elsie' && k !== OTHER_SIZE) label = itemSizes(it).find((s) => 'size:' + sizeKey(s) === k) || k.slice(5);
        map.set(k, { key: k, label, count: 0 });
      }
      map.get(k).count++;
    }
  }
  for (const k of selected) if (!map.has(k)) map.set(k, { key: k, label: k === OTHER_SIZE ? 'Other' : k.startsWith('size:') ? k.slice(5).toUpperCase() : k, count: 0 });
  const ageOrder = (k) => AGE_BUCKETS.findIndex((b) => b.key === k);
  return [...map.values()].sort((a, b) => {
    if ((a.key === OTHER_SIZE) !== (b.key === OTHER_SIZE)) return a.key === OTHER_SIZE ? 1 : -1;
    if (owner === 'elsie') return ageOrder(a.key) - ageOrder(b.key);
    const x = adultOrder(a.label), y = adultOrder(b.label);
    return x[0] - y[0] || x[1] - y[1] || a.label.localeCompare(b.label);
  });
}
export function matchesSizeFilter(it, owner, selected = []) {
  if (!selected || !selected.length) return true;
  return sizeFilterKeys(it, owner).some((k) => selected.includes(k));
}
export function filterBySize(items, owner, selected = []) {
  return !selected || !selected.length ? items : items.filter((it) => matchesSizeFilter(it, owner, selected));
}

export function sizeChoices(owner) {
  if (owner === 'elsie') return [
    { label: 'Baby', sizes: ['0-3M', '3-6M', '6-9M', '6-12M', '9-12M', '12M', '12-18M', '18M', '18-24M', '24M'] },
    { label: 'Toddler', sizes: ['2T', '2Y', '3T', '3Y', '4T', '4Y', '5T', '5Y'] },
  ];
  return [
    { label: 'Letters', sizes: ['XS', 'S', 'M', 'L', 'XL'] },
    { label: 'Numeric', sizes: ['0', '2', '4', '6', '8', '10', '12', '14', '16'] },
    { label: 'Shoes', sizes: ['5', '5.5', '6', '6.5', '7', '7.5', '8', '8.5', '9', '9.5', '10', '10.5', '11', '12'].map((s) => 'US ' + s) },
  ];
}
