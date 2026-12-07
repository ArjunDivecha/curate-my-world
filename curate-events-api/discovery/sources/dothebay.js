/**
 * discovery/sources/dothebay.js
 * DoTheBay (dothebay.com) adapter. Reads the site's JSON listing for every day in the window:
 *   https://dothebay.com/events/YYYY/M/D.json?page=N   (all pages, sequential, ~400 ms apart)
 * Each event carries tz_adjusted_begin_date, a true Pacific start time with offset.
 *  - Ongoing events (is_ongoing, e.g. holiday lights, exhibits) are listed on every day of their run;
 *    they are emitted ONCE, dated on the first window day they appear, with "Runs through <date>".
 *  - Other events: one candidate per listed day, same time-of-day.
 * Inputs: the URLs above (network). Outputs: none; this adapter writes no files.
 * Exports: name, fetchEvents, parseDoTheBay (pure, used by tests).
 */
import { candidate, inWindow } from '../lib/event.js';
import { fetchJson } from '../lib/http.js';

export const name = 'dothebay';
const BASE = 'https://dothebay.com';
const PAUSE_MS = 400;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const wall = (iso) => (typeof iso === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(iso) ? `${iso.slice(0, 16)}:00` : null);

/**
 * pages: [{ day:'YYYY-MM-DD', events:[...] }] in day order (events = the response's events[]).
 * Returns { events, notes }.
 */
export function parseDoTheBay(pages, { from, to }) {
  const events = [];
  const notes = [];
  const seenOngoing = new Set();
  let dropped = 0;
  for (const { day, events: list } of pages) {
    for (const e of list || []) {
      const begin = wall(e.tz_adjusted_begin_date);
      if (!begin) { dropped++; continue; }
      const time = begin.slice(11);
      const timeKnown = time !== '00:00:00';
      let description = e.excerpt || '';
      let price = e.is_free ? 'Free' : null;
      if (e.ticket_info) { if (/\$/.test(e.ticket_info)) price = e.ticket_info; else description = `${e.ticket_info}. ${description}`; }
      const startDay = day;
      let endLocal = null;
      if (e.is_ongoing) {
        if (seenOngoing.has(e.id)) continue;
        seenOngoing.add(e.id);
        const through = e.end_date || (e.tz_adjusted_end_date || '').slice(0, 10);
        if (through) description = `Runs through ${through}. ${description}`;
      } else if (!e.end_date || e.end_date === e.begin_date) {
        const end = wall(e.tz_adjusted_end_date);
        if (end && end > `${day}T${time}`) endLocal = end.slice(0, 10) === begin.slice(0, 10) && day === begin.slice(0, 10) ? end : `${day}${end.slice(10)}`;
      }
      const v = e.venue || {};
      const c = candidate({
        title: e.title, startLocal: `${startDay}T${time}`, timeKnown, endLocal,
        venue: v.title, address: v.address, city: v.city,
        url: e.permalink ? `${BASE}${e.permalink}` : '', sourceUrl: `${BASE}/events/${day.split('-').map(Number).join('/')}.json`,
        source: name, categoryHint: e.category || null, description, price,
        imageUrl: e.imagery?.aws?.image || e.imagery?.aws?.cover_image_h_630_w_1200 || null,
      });
      if (!c) { dropped++; continue; }
      if (inWindow(c, from, to)) events.push(c);
    }
  }
  if (dropped) notes.push(`dropped ${dropped} events with unusable title or date`);
  return { events, notes };
}

function* days(from, to) {
  const d = new Date(`${from}T12:00:00Z`);
  const end = new Date(`${to}T12:00:00Z`);
  for (; d <= end; d.setUTCDate(d.getUTCDate() + 1)) yield d.toISOString().slice(0, 10);
}

export async function fetchEvents({ from, to, ctx }) {
  const pages = [];
  let requests = 0;
  const notes = [];
  for (const day of days(from, to)) {
    const [y, m, d] = day.split('-').map(Number);
    let page = 1;
    let totalPages = 1;
    do {
      const url = `${BASE}/events/${y}/${m}/${d}.json${page > 1 ? `?page=${page}` : ''}`;
      if (requests) await sleep(PAUSE_MS);
      let json;
      try { json = await fetchJson(url); requests++; } catch (err) {
        if (requests === 0) throw err; // first request failing means the source is down
        notes.push(`${day} page ${page}: ${err.message}`);
        break;
      }
      pages.push({ day, events: json.events || [] });
      totalPages = json.paging?.total_pages || 1;
      page++;
    } while (page <= totalPages);
  }
  const parsed = parseDoTheBay(pages, { from, to });
  ctx?.log?.(`dothebay: ${requests} requests, ${parsed.events.length} events`);
  return { events: parsed.events, stats: { requests, notes: [...notes, ...parsed.notes] } };
}
