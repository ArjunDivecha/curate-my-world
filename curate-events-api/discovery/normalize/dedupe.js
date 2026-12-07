/**
 * discovery/normalize/dedupe.js
 * Merges the same event found by several sources. No file or network I/O.
 *
 * Same event = same Pacific date AND sameTitle(tokens) (discovery/lib/text.js, the rule measured in the
 * bake-off) AND (venues match by the same rule, or either venue is empty) AND, when both start times are
 * known, they are no more than 3 hours apart (so an early and a late show of one act stay two events).
 * Candidates are found through an index on date + title token, so ~15,000 events stay fast.
 *
 * Survivor: each field comes from the highest-priority source that has it (priority = order of
 * config.SOURCES); a known time beats an unknown one regardless of priority; the event's own page url beats
 * none; the longest description wins; `_foundBy` lists every contributing source in priority order.
 * Second rule (added 2026-12-07): same date AND venues match (both non-empty, same venue rule) AND both start
 * times known and EQUAL AND one title's token set is a subset of the other's ("ZooLights" / "ZooLights at the San
 * Francisco Zoo"). Equal known times and a real subset are both required, nothing looser.
 * Exact repeats within one source (same source, start, title, venue) are collapsed first; their page URLs are
 * kept for provenance.
 *
 * Provenance per merged event: `_domains` = sorted distinct registrable domains (lib/domain.js) of the sourceUrl
 * of every contributing candidate whose source is NOT in config.TRUSTED_SOURCES; `_pages` = up to 5 distinct
 * sourceUrls (priority order, any source).
 */
import { SOURCES, TRUSTED_SOURCES } from '../config.js';
import { domainOf } from '../lib/domain.js';
import { norm, tokens, sameTitle } from '../lib/text.js';

const prio = (s) => { const i = SOURCES.indexOf(s); return i < 0 ? SOURCES.length : i; };
const MAX_TIME_GAP_MIN = 180;

function toks(s) {
  const t = tokens(s);
  if (t.size) return t;
  return new Set(norm(s).split(' ').filter(Boolean));   // all-stop-word titles such as "The Show"
}
const minutes = (local) => Number(local.slice(11, 13)) * 60 + Number(local.slice(14, 16));

const isSubset = (small, big) => small.size > 0 && small.size <= big.size && [...small].every((t) => big.has(t));

/** The second merge rule: equal known start times, matching non-empty venues, one title a token subset of the other. */
function subsetEvent(a, b) {
  if (!a.ev.venue || !b.ev.venue || !sameTitle(a.vt, b.vt)) return false;
  if (!a.ev.timeKnown || !b.ev.timeKnown || a.ev.startLocal !== b.ev.startLocal) return false;
  return isSubset(a.tt, b.tt) || isSubset(b.tt, a.tt);
}

function sameEvent(a, b) {
  if (a.date !== b.date) return false;
  if (subsetEvent(a, b)) return true;
  if (!sameTitle(a.tt, b.tt)) return false;
  if (a.ev.venue && b.ev.venue && !sameTitle(a.vt, b.vt)) return false;
  if (a.ev.timeKnown && b.ev.timeKnown && Math.abs(minutes(a.ev.startLocal) - minutes(b.ev.startLocal)) > MAX_TIME_GAP_MIN) return false;
  return true;
}

function merge(members) {
  const sorted = [...members].sort((x, y) => prio(x.source) - prio(y.source));
  const first = (f) => { for (const m of sorted) if (m[f]) return m[f]; return ''; };
  const timed = sorted.find((m) => m.timeKnown);
  const lead = timed || sorted[0];
  const category = sorted.find((m) => m.category && m.category !== 'other')?.category || sorted[0].category;
  const out = {
    ...sorted[0],
    title: first('title'), venue: first('venue'), address: first('address'), city: first('city'), county: first('county'),
    url: first('url'), sourceUrl: first('sourceUrl'), categoryHint: first('categoryHint') || null,
    imageUrl: first('imageUrl') || null, price: first('price') || null,
    description: sorted.reduce((best, m) => ((m.description || '').length > best.length ? m.description : best), ''),
    startLocal: lead.startLocal, timeKnown: Boolean(timed), endLocal: lead.endLocal || first('endLocal') || null,
    source: sorted[0].source,
    _foundBy: [...new Set(sorted.map((m) => m.source))],
  };
  delete out._alsoPages;
  const pages = sorted.flatMap((m) => [m.sourceUrl, ...(m._alsoPages || [])]).filter(Boolean);
  out._pages = [...new Set(pages)].slice(0, 5);
  const doms = new Set();
  for (const m of sorted) {
    if (TRUSTED_SOURCES.includes(m.source)) continue;
    for (const u of [m.sourceUrl, ...(m._alsoPages || [])]) { const d = domainOf(u || ''); if (d) doms.add(d); }
  }
  out._domains = [...doms].sort();
  if (category !== undefined) out.category = category;
  return out;
}

/** @returns {Array} merged events (new objects), in input order of each cluster's first member. */
export function dedupe(events) {
  // 1. exact repeats within a source
  const seenExact = new Map();
  const items = [];
  for (const ev0 of events) {
    const k = `${ev0.source}|${ev0.startLocal}|${norm(ev0.title)}|${norm(ev0.venue)}`;
    if (seenExact.has(k)) { if (ev0.sourceUrl) (seenExact.get(k)._alsoPages ||= []).push(ev0.sourceUrl); continue; }
    const ev = { ...ev0 };
    seenExact.set(k, ev);
    items.push({ ev, date: ev.startLocal.slice(0, 10), tt: toks(ev.title), vt: tokens(ev.venue) });
  }

  // 2. union-find over an index of date|title-token
  const parent = items.map((_, i) => i);
  const find = (i) => { while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; } return i; };
  const index = new Map();
  items.forEach((it, i) => {
    const seen = new Set();
    for (const t of it.tt) {
      const key = `${it.date}|${t}`;
      for (const j of index.get(key) || []) {
        if (seen.has(j)) continue;
        seen.add(j);
        if (find(i) !== find(j) && sameEvent(it, items[j])) parent[find(i)] = find(j);
      }
      if (!index.has(key)) index.set(key, []);
      index.get(key).push(i);
    }
  });

  const clusters = new Map();
  items.forEach((it, i) => { const r = find(i); if (!clusters.has(r)) clusters.set(r, []); clusters.get(r).push(it.ev); });
  return [...clusters.values()].map(merge);
}
