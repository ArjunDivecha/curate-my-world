/**
 * discovery/sources/foopee.js
 * "The List" (Bay Area punk/indie/rock shows, foopee.com). Reads the by-date pages:
 *   http://www.foopee.com/punk/the-list/            (index, links to by-date.N.html)
 *   http://www.foopee.com/punk/the-list/by-date.N.html   (one week each, fetched in order until past the window)
 * Page shape: a date line "<LI><A NAME="dec_05"><B>Sat Dec 5</B>" followed by one line per show:
 *   <B><A>Venue, City</A></B> <A>Band</A>, <A>Band</A> age price time(s) flags
 * The year is not printed: it is inferred as the year in which the weekday matches, nearest upcoming.
 * Time: "7pm/8pm" is doors/show; the show (later) time is used. No time -> unknown.
 * Inputs: the URLs above (network). Outputs: none; this adapter writes no files.
 * Exports: name, fetchEvents, parseFoopeePage (pure, used by tests).
 */
import { candidate, inWindow } from '../lib/event.js';
import { fetchText } from '../lib/http.js';

export const name = 'foopee';
const BASE = 'http://www.foopee.com/punk/the-list/';
const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const decode = (s) => s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/&nbsp;/g, ' ');
const strip = (s) => decode(s.replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();

/** Year for (weekday, month, day): the one whose weekday matches, within [from-30d, from+400d]. */
export function inferDate(wd, mon, day, from) {
  const fy = Number(from.slice(0, 4));
  const lo = new Date(`${from}T00:00:00Z`).getTime() - 30 * 864e5;
  const hi = new Date(`${from}T00:00:00Z`).getTime() + 400 * 864e5;
  for (const y of [fy - 1, fy, fy + 1]) {
    const d = new Date(Date.UTC(y, mon - 1, day));
    if (d.getUTCMonth() !== mon - 1 || d.getUTCDay() !== WEEKDAYS.indexOf(wd)) continue;
    if (d.getTime() >= lo && d.getTime() <= hi) return d.toISOString().slice(0, 10);
  }
  return null;
}

const T = String.raw`(?:\d{1,2}(?::\d{2})?(?:am|pm)|noon)`;
const TIME_RE = new RegExp(String.raw`(?<![\w$.])(${T})(?:/(${T}))?(?![\w])`, 'i');
const PRICE_RE = /\$\d[\d.,]*\+?(?:\s*(?:\/|-|to)\s*\$?\d[\d.,]*\+?)?(?:\s+(?:sliding|donation|suggested))?|\bfree\b/i;

function toHHMM(t) {
  const s = t.toLowerCase();
  if (s === 'noon') return '12:00';
  const m = /^(\d{1,2})(?::(\d{2}))?(am|pm)$/.exec(s);
  if (!m) return null;
  const h = (Number(m[1]) % 12) + (m[3] === 'pm' ? 12 : 0);
  return `${String(h).padStart(2, '0')}:${m[2] || '00'}`;
}

const CITY_FIX = { 'S.F.': 'San Francisco', SF: 'San Francisco' };

export function parseFoopeePage(html, { from, to }) {
  const events = [];
  let dropped = 0;
  let day = null;
  let maxDay = null;
  for (const line of html.split(/\r?\n/)) {
    const dm = /<LI><A NAME="[^"]*"><B>(\w{3}) (\w{3}) (\d{1,2})<\/B>/i.exec(line);
    if (dm) {
      day = inferDate(dm[1].toLowerCase(), MONTHS[dm[2].toLowerCase()], Number(dm[3]), from);
      if (!day) dropped++;
      if (day && (!maxDay || day > maxDay)) maxDay = day;
      continue;
    }
    const em = /^<LI><B><A HREF="[^"]*">([^<]*)<\/A><\/B>(.*)$/i.exec(line);
    if (!em || !day) { if (em && !day) dropped++; continue; }
    const place = decode(em[1]).trim();
    const rest = em[2];
    const bands = [...rest.matchAll(/<A HREF="by-band[^"]*">([^<]*)<\/A>/gi)].map((m) => decode(m[1]).trim()).filter(Boolean);
    const lastA = rest.toLowerCase().lastIndexOf('</a>');
    const trailing = strip(lastA >= 0 ? rest.slice(lastA + 4) : rest);
    const parts = place.split(',').map((x) => x.trim()).filter(Boolean);
    const venue = parts[0] || '';
    let city = parts.length > 1 ? parts[parts.length - 1] : '';
    city = CITY_FIX[city] || city;
    const address = parts.length > 2 ? parts.slice(1, -1).join(', ') : '';
    const tm = TIME_RE.exec(trailing);
    const showTime = tm ? toHHMM(tm[2] || tm[1]) : null;
    const startLocal = `${day}T${showTime || '00:00'}:00`;
    const pm = PRICE_RE.exec(trailing);
    const c = candidate({
      title: bands.join(', '), startLocal, timeKnown: Boolean(showTime), venue, address, city, url: '',
      sourceUrl: BASE, source: name, categoryHint: 'music: punk/indie',
      description: trailing ? `The List: ${trailing}` : '', price: pm ? pm[0] : null,
    });
    if (!c) { dropped++; continue; }
    if (inWindow(c, from, to)) events.push(c);
  }
  return { events, maxDay, notes: dropped ? [`dropped ${dropped} lines with unusable date or title`] : [] };
}

export async function fetchEvents({ from, to, ctx }) {
  const index = await fetchText(BASE);
  const pages = [...index.matchAll(/HREF="(by-date\.\d+\.html)"/gi)].map((m) => m[1]);
  if (!pages.length) throw new Error('foopee: no by-date pages found on the index page');
  const events = [];
  const notes = [];
  let requests = 1;
  for (const p of pages) {
    await sleep(400);
    const html = await fetchText(`${BASE}${p}`);
    requests++;
    const r = parseFoopeePage(html, { from, to });
    events.push(...r.events);
    notes.push(...r.notes);
    if (r.maxDay && r.maxDay > to) break;
  }
  ctx?.log?.(`foopee: ${requests} requests, ${events.length} events`);
  return { events, stats: { requests, notes } };
}
