/**
 * discovery/sources/nineteenhz.js
 * 19hz.info Bay Area electronic/club listings. Reads one CSV (no header row):
 *   https://19hz.info/events_BayArea.csv
 * Columns (0-based): 0 date text, 1 title, 2 genre tags, 3 "Venue (City)", 4 time range ("9pm-2am"),
 * 5 price, 6 age, 7 organisers, 8 event link, 9 secondary link, 10 sortable date as an Excel serial
 * (days since 1899-12-30; the fraction is the start time). The serial supplies date and start time;
 * a serial with no fraction (midnight) means the time is unknown.
 * Inputs: the URL above (network). Outputs: none; this adapter writes no files.
 * Exports: name, fetchEvents, parseNineteenHz (pure, used by tests), parseCsv.
 */
import { candidate, inWindow } from '../lib/event.js';
import { fetchText } from '../lib/http.js';

export const name = 'nineteenhz';
const URL_CSV = 'https://19hz.info/events_BayArea.csv';

/** RFC-4180-style CSV parser: quoted fields, doubled quotes, commas and newlines inside quotes. */
export function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') { if (text[i + 1] === '"') { field += '"'; i++; } else quoted = false; } else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { row.push(field); field = ''; } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(field); field = '';
      if (row.length > 1 || row[0] !== '') rows.push(row);
      row = [];
    } else field += ch;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows;
}

/** Excel serial -> naive 'YYYY-MM-DDTHH:MM:00' (rounded to the minute) or null. */
function serialToLocal(serial) {
  const n = Number(serial);
  if (!Number.isFinite(n) || n < 30000) return null;
  const d = new Date(Date.UTC(1899, 11, 30) + Math.round(n * 1440) * 60000);
  return d.toISOString().slice(0, 16) + ':00';
}

/** Parse a clock like "9pm", "7:30pm", "noon" -> minutes after midnight, or null. */
function clock(t) {
  if (!t) return null;
  const s = t.trim().toLowerCase();
  if (s === 'noon') return 720;
  if (s === 'midnight') return 1440;
  const m = /^(\d{1,2})(?::(\d{2}))?\s*(am|pm)$/.exec(s);
  if (!m) return null;
  let h = Number(m[1]) % 12;
  if (m[3] === 'pm') h += 12;
  return h * 60 + Number(m[2] || 0);
}

const addDay = (day) => { const d = new Date(`${day}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + 1); return d.toISOString().slice(0, 10); };

export function parseNineteenHz(csvText, { from, to }) {
  const rows = parseCsv(csvText);
  const events = [];
  let dropped = 0;
  for (const r of rows) {
    if (r.length < 11) { dropped++; continue; }
    const [, title, tags, venueCity, timeText, price, age, orgs, link1, link2, serial] = r;
    const startLocal = serialToLocal(serial);
    if (!startLocal) { dropped++; continue; }
    const timeKnown = !startLocal.endsWith('T00:00:00');
    const vm = /^(.*?)\s*\(([^()]*)\)\s*$/.exec(venueCity || '');
    const venue = vm ? vm[1] : (venueCity || '');
    const city = vm ? vm[2] : '';
    let endLocal = null;
    const range = (timeText || '').split('-');
    if (timeKnown && range.length === 2) {
      const e = clock(range[1]);
      const s = Number(startLocal.slice(11, 13)) * 60 + Number(startLocal.slice(14, 16));
      if (e != null) {
        const day = e <= s ? addDay(startLocal.slice(0, 10)) : startLocal.slice(0, 10);
        const em = e % 1440;
        endLocal = `${e === 1440 ? addDay(startLocal.slice(0, 10)) : day}T${String(Math.floor(em / 60)).padStart(2, '0')}:${String(em % 60).padStart(2, '0')}:00`;
      }
    }
    const extra = [age && `Ages: ${age}`, orgs && `Presented by ${orgs}`, tags && `Genres: ${tags}`].filter(Boolean).join('. ');
    const c = candidate({
      title, startLocal, timeKnown, endLocal, venue, city, url: link1 || link2 || '', sourceUrl: URL_CSV, source: name,
      categoryHint: `music: ${tags || ''}`.trim().replace(/:$/, ''), description: extra, price: price || null,
    });
    if (!c) { dropped++; continue; }
    if (inWindow(c, from, to)) events.push(c);
  }
  return { events, notes: dropped ? [`dropped ${dropped} rows with unusable title, date or column count`] : [] };
}

export async function fetchEvents({ from, to, ctx }) {
  const text = await fetchText(URL_CSV);
  const { events, notes } = parseNineteenHz(text, { from, to });
  ctx?.log?.(`nineteenhz: ${events.length} events`);
  return { events, stats: { requests: 1, notes } };
}
