/**
 * discovery/sources/stanford.js
 * Stanford events (Localist API, events.stanford.edu):
 *   https://events.stanford.edu/api/2/events?start=YYYY-MM-DD&end=YYYY-MM-DD&pp=100&page=N
 * Selection rules (decided from the live filters):
 *  - public only: filters.event_audience must include "Everyone" or "General Public"; private events dropped;
 *    events with no audience filter are dropped because openness cannot be told.
 *  - dropped event types: Academic Dates, Meeting, Support Space; virtual-only (no place) events;
 *    all-day items with no location whose title reads administrative (deadline, no classes, exams...).
 *  - one candidate per in-window instance; exhibitions and all-day items recurring on several window days
 *    are emitted once on the first day with "Runs through <date>".
 * City is Stanford. categoryHint = event type names. All-day -> time unknown.
 * Inputs: the URL above (network). Outputs: none; this adapter writes no files.
 * Exports: name, fetchEvents, parseStanford (pure, used by tests).
 */
import { candidate, toPacificLocal } from '../lib/event.js';
import { fetchJson } from '../lib/http.js';

export const name = 'stanford';
const API = 'https://events.stanford.edu/api/2/events';
const SKIP_TYPES = new Set(['academic dates', 'meeting', 'support space']);
const ADMIN_RE = /\b(deadline|no classes|exam|examinations|instruction|quarter|holiday|registration|drop|enrollment|grades?)\b/i;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** items: the raw `events` array from one or more API pages. */
export function parseStanford(items, { from, to, sourceUrl = API }) {
  const events = [];
  const stats = { private: 0, notPublic: 0, skippedType: 0, virtual: 0, admin: 0 };
  const seen = new Set();
  for (const it of items) {
    const e = it.event || it;
    if (e.private || e.status === 'deleted') { stats.private++; continue; }
    const aud = (e.filters?.event_audience || []).map((a) => a.name.toLowerCase());
    if (!aud.includes('everyone') && !aud.includes('general public')) { stats.notPublic++; continue; }
    const types = (e.filters?.event_types || []).map((t) => t.name);
    if (types.some((t) => SKIP_TYPES.has(t.toLowerCase()))) { stats.skippedType++; continue; }
    if (e.experience === 'virtual' && !e.location_name) { stats.virtual++; continue; }
    const inst = (e.event_instances || []).map((i) => i.event_instance).filter(Boolean)
      .map((i) => ({ ...i, local: toPacificLocal(i.start) })).filter((i) => i.local && i.local.slice(0, 10) >= from && i.local.slice(0, 10) <= to)
      .sort((a, b) => a.local.localeCompare(b.local));
    if (!inst.length) continue;
    const isExhibit = types.some((t) => /^exhibition$/i.test(t));
    const allDay = inst.filter((i) => i.all_day);
    if (allDay.length && !e.location_name && ADMIN_RE.test(e.title || '')) { stats.admin++; continue; }
    const base = (i, extra = {}) => candidate({
      title: e.title, startLocal: i.all_day ? `${i.local.slice(0, 10)}T00:00:00` : i.local, timeKnown: !i.all_day,
      endLocal: !i.all_day && i.end ? toPacificLocal(i.end) : null,
      venue: e.location_name || e.location || '', address: e.address || '', city: e.geo?.city || 'Stanford',
      url: e.localist_url || '', sourceUrl, source: name, categoryHint: types.join(', ') || null,
      description: e.description_text || '', imageUrl: e.photo_url || null,
      price: e.free ? 'Free' : (e.ticket_cost || null), ...extra,
    });
    const push = (c) => { if (c) { const k = `${e.id}|${c.startLocal}`; if (!seen.has(k)) { seen.add(k); events.push(c); } } };
    if (isExhibit && inst.length > 1) {
      const through = e.last_date || inst[inst.length - 1].local.slice(0, 10);
      push(base(inst[0], { description: `Runs through ${through}. ${e.description_text || ''}` }));
    } else if (allDay.length > 1) {
      const through = e.last_date || allDay[allDay.length - 1].local.slice(0, 10);
      push(base(allDay[0], { description: `Runs through ${through}. ${e.description_text || ''}` }));
      inst.filter((i) => !i.all_day).forEach((i) => push(base(i)));
    } else {
      inst.forEach((i) => push(base(i)));
    }
  }
  return { events, notes: Object.entries(stats).filter(([, n]) => n).map(([k, n]) => `${k}: ${n} events dropped`) };
}

export async function fetchEvents({ from, to, ctx }) {
  const items = [];
  let page = 1;
  let total = 1;
  let requests = 0;
  do {
    if (requests) await sleep(400);
    const json = await fetchJson(`${API}?start=${from}&end=${to}&pp=100&page=${page}`);
    requests++;
    items.push(...(json.events || []));
    total = json.page?.total || 1;
    page++;
  } while (page <= total);
  const { events, notes } = parseStanford(items, { from, to });
  ctx?.log?.(`stanford: ${requests} requests, ${items.length} raw, ${events.length} kept`);
  return { events, stats: { requests, notes: [`${items.length} raw events fetched`, ...notes] } };
}
