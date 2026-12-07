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
 * Exact repeats within one source (same source, start, title, venue) are collapsed first.
 */
import { SOURCES } from '../config.js';
import { norm, tokens, sameTitle } from '../lib/text.js';

const prio = (s) => { const i = SOURCES.indexOf(s); return i < 0 ? SOURCES.length : i; };
const MAX_TIME_GAP_MIN = 180;

function toks(s) {
  const t = tokens(s);
  if (t.size) return t;
  return new Set(norm(s).split(' ').filter(Boolean));   // all-stop-word titles such as "The Show"
}
const minutes = (local) => Number(local.slice(11, 13)) * 60 + Number(local.slice(14, 16));

function sameEvent(a, b) {
  if (a.date !== b.date) return false;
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
  if (category !== undefined) out.category = category;
  return out;
}

/** @returns {Array} merged events (new objects), in input order of each cluster's first member. */
export function dedupe(events) {
  // 1. exact repeats within a source
  const seenExact = new Set();
  const items = [];
  for (const ev of events) {
    const k = `${ev.source}|${ev.startLocal}|${norm(ev.title)}|${norm(ev.venue)}`;
    if (seenExact.has(k)) continue;
    seenExact.add(k);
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
