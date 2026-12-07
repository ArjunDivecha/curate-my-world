/**
 * discovery/lib/text.js
 * Title/venue normalising shared by dedupe, caching and tests. No file I/O.
 * The matching rule is the one measured in the bake-off (scripts/search_discovery_bakeoff.py).
 */
const STOP = new Set('the a an and of at in on with presents present live tour show event san francisco sf bay area 2026 2027 feat featuring ft'.split(' '));

export const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();

export function tokens(s) {
  return new Set(norm(s).split(' ').filter((t) => t.length > 1 && !STOP.has(t)));
}

/** True when two token sets are the same event title. One-word titles must match exactly. */
export function sameTitle(a, b) {
  if (!a.size || !b.size) return false;
  const small = Math.min(a.size, b.size);
  if (small < 2) return a.size === b.size && [...a].every((t) => b.has(t));
  let inter = 0;
  for (const t of a) if (b.has(t)) inter++;
  return inter / small >= 0.8 && inter >= 2;
}
