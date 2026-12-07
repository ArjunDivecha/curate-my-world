/**
 * discovery/sources/ticketmaster.js
 * Source adapter: Ticketmaster Discovery API v2, SF Bay Area market (dmaId 382), every event in the window.
 *
 * Why it exists: the old pipeline kept only 215 of the ~1,200 Ticketmaster events in 30 days. This adapter
 * pages through all of them. The API caps deep paging at item 1,000 (size x page), so the window is cut
 * into 5-day slices; any slice that still reports more than 1,000 is halved until it fits.
 *
 * Inputs : Ticketmaster key via discovery/lib/env.js (TICKETMASTER_CONSUMER_KEY);
 *          https://app.ticketmaster.com/discovery/v2/events.json (network).
 * Outputs: none on disk. Returns { events: [CandidateEvent], stats } to discovery/run.js, which writes
 *          /Users/arjundivecha/Dropbox/AAA Backup/A Working/Curate-My-World Squirtle/logs/discovery_run_<ts>/raw/ticketmaster.json
 * Rules  : localDate/localTime are already venue-local Pacific, used as is (never converted from UTC).
 *          Events with no localDate and cancelled events are dropped and counted in stats.notes.
 *          Sports segment is excluded in the query (classificationId negation) and again client-side.
 *          Pace: ~250 ms between calls (limit is 5 calls a second).
 */
import { requireKey } from '../lib/env.js';
import { fetchJson } from '../lib/http.js';
import { candidate, toPacificLocal } from '../lib/event.js';

export const name = 'ticketmaster';

const BASE = 'https://app.ticketmaster.com/discovery/v2/events.json';
const SPORTS_SEGMENT_ID = 'KZFzniwnSyZfZ7v7nE';
const PAGE_SIZE = 200;
const DEEP_PAGE_CAP = 1000;
const SLICE_MS = 5 * 86400_000;
const PAUSE_MS = 250;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Pacific wall-clock date + time -> UTC milliseconds (tries both Pacific offsets and verifies). */
export function pacificToUtcMs(dateStr, h = 0, m = 0, s = 0) {
  const [Y, M, D] = dateStr.split('-').map(Number);
  const want = `${dateStr}T${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:00`;
  for (const off of [8, 7]) {
    const ms = Date.UTC(Y, M - 1, D, h + off, m, s);
    if (toPacificLocal(new Date(ms)) === want) return ms;
  }
  throw new Error(`cannot convert Pacific ${dateStr} ${h}:${m} to UTC`);
}

const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');

function priceText(ranges) {
  const r = Array.isArray(ranges) ? ranges[0] : null;
  if (!r || typeof r.min !== 'number') return null;
  const fmt = (n) => `$${Number.isInteger(n) ? n : n.toFixed(2)}`;
  if (r.currency && r.currency !== 'USD') return `${r.min}${r.max > r.min ? `-${r.max}` : ''} ${r.currency}`;
  return r.max > r.min ? `${fmt(r.min)} - ${fmt(r.max)}` : fmt(r.min);
}

function pickImage(images) {
  if (!Array.isArray(images) || !images.length) return null;
  const good = images.find((i) => i.ratio === '16_9' && i.width >= 640 && !i.fallback) || images.find((i) => i.width >= 640 && !i.fallback) || images[0];
  return good?.url || null;
}

/**
 * Map one raw Ticketmaster event to a CandidateEvent.
 * Returns { event } or { drop: 'no-date' | 'cancelled' | 'sports' | 'invalid' }.
 */
export function mapEvent(raw, sourceUrl = BASE) {
  const status = String(raw?.dates?.status?.code || '').toLowerCase();
  if (status === 'cancelled' || status === 'canceled') return { drop: 'cancelled' };
  const start = raw?.dates?.start || {};
  const localDate = start.localDate;
  if (!localDate || !/^\d{4}-\d{2}-\d{2}$/.test(localDate)) return { drop: 'no-date' };
  const cls = raw.classifications?.[0] || {};
  if (cls.segment?.name === 'Sports') return { drop: 'sports' };

  const lt = typeof start.localTime === 'string' ? start.localTime.match(/^(\d{2}):(\d{2})/) : null;
  const timeKnown = Boolean(lt) && !start.timeTBA && !start.noSpecificTime;
  const startLocal = `${localDate}T${timeKnown ? `${lt[1]}:${lt[2]}` : '00:00'}:00`;

  const v = raw._embedded?.venues?.[0] || {};
  const hint = [cls.segment?.name, cls.genre?.name, cls.subGenre?.name].filter((x) => x && x !== 'Undefined').join(' / ');
  const ev = candidate({
    title: raw.name, startLocal, timeKnown,
    venue: v.name, address: v.address?.line1, city: v.city?.name,
    url: raw.url, sourceUrl, source: name,
    categoryHint: hint || null,
    description: raw.info || raw.pleaseNote || '',
    imageUrl: pickImage(raw.images), price: priceText(raw.priceRanges),
  });
  return ev ? { event: ev } : { drop: 'invalid' };
}

export async function fetchEvents({ from, to, ctx }) {
  const apikey = requireKey('TICKETMASTER');
  const stats = { requests: 0, notes: [], rawEvents: 0, slices: 0, halvedSlices: 0, dropped: { 'no-date': 0, cancelled: 0, sports: 0, invalid: 0, duplicate: 0 } };
  const events = [];
  const seen = new Set();
  const log = (m) => ctx?.log?.(`[ticketmaster] ${m}`);

  async function call(startMs, endMs, page) {
    if (stats.requests) await sleep(PAUSE_MS);
    stats.requests++;
    const q = new URLSearchParams({
      apikey, dmaId: '382', size: String(PAGE_SIZE), page: String(page), sort: 'date,asc',
      startDateTime: iso(startMs), endDateTime: iso(endMs - 1000), classificationId: `-${SPORTS_SEGMENT_ID}`,
    });
    return fetchJson(`${BASE}?${q}`, { timeoutMs: 30000 });
  }

  function take(rawEvents) {
    for (const raw of rawEvents) {
      stats.rawEvents++;
      if (raw.id) { if (seen.has(raw.id)) { stats.dropped.duplicate++; continue; } seen.add(raw.id); }
      const r = mapEvent(raw);
      if (r.event) events.push(r.event); else stats.dropped[r.drop]++;
    }
  }

  async function slice(a, b) {
    const first = await call(a, b, 0);
    const total = first?.page?.totalElements ?? 0;
    if (total > DEEP_PAGE_CAP && b - a > 3600_000) {
      stats.halvedSlices++;
      const mid = a + Math.floor((b - a) / 2000) * 1000;
      await slice(a, mid); await slice(mid, b);
      return;
    }
    if (total > DEEP_PAGE_CAP) stats.notes.push(`slice ${iso(a)}..${iso(b)} has ${total} events in under an hour; only the first ${DEEP_PAGE_CAP} were reachable`);
    stats.slices++;
    take(first?._embedded?.events || []);
    const pages = Math.min(Math.ceil(total / PAGE_SIZE), DEEP_PAGE_CAP / PAGE_SIZE);
    for (let p = 1; p < pages; p++) take((await call(a, b, p))?._embedded?.events || []);
    log(`${iso(a)}..${iso(b)}: ${total} reported`);
  }

  const startMs = pacificToUtcMs(from, 0, 0, 0);
  const endMs = pacificToUtcMs(to, 23, 59, 59) + 1000;
  for (let a = startMs; a < endMs; a += SLICE_MS) await slice(a, Math.min(a + SLICE_MS, endMs));

  for (const [k, n] of Object.entries(stats.dropped)) if (n) stats.notes.push(`dropped ${n} ${k} event${n === 1 ? '' : 's'}`);
  if (!events.length) throw new Error('Ticketmaster returned no usable events for the window');
  return { events, stats };
}
