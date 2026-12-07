/**
 * discovery/sources/google_events.js
 * Source: Google Events through SerpApi (engine=google_events). No model: fields are mapped directly.
 * One search per phrase x city (config.GOOGLE_EVENTS), run as a slow sequential "sweep" at most once
 * every minDaysBetweenSweeps days. Between sweeps the previous sweep's events are returned, re-filtered
 * to the current window. Paging (`start`) and date chips (`htichips`) are never used: measured to return
 * identical results. "Google hasn't returned any results" is not an error and is not charged.
 *
 * Budget guard (paid plan, 1,000 searches a month):
 *   state file (atomic writes, updated after every charged call):
 *     /Users/arjundivecha/Dropbox/AAA Backup/A Working/Curate-My-World Squirtle/data/discovery-serpapi-usage.json
 *       { month:'YYYY-MM', searches:N, lastSweepAt:ISO }
 *   before a sweep the true balance is read from https://serpapi.com/account.json (total_searches_left);
 *   no call starts if the local month count >= monthlyCap or the account has < 20 searches left.
 * Cache of the last sweep's candidates: <ctx.cacheDir>/google_events_last.json
 *   (normally /Users/arjundivecha/Dropbox/AAA Backup/A Working/Curate-My-World Squirtle/data/discovery-cache/google_events_last.json)
 * Inputs : SERPAPI_API_KEY (lib/env.js, never logged); config.GOOGLE_EVENTS
 * ctx.limits (testing): maxSearches, secondsBetweenCalls, forceSweep. A capped sweep does not set
 * lastSweepAt and does not replace google_events_last.json, so it can never block the real sweep.
 * HTTP 429 stops the sweep and keeps what was gathered; HTTP 401 throws.
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { requireKey } from '../lib/env.js';
import { fetchJson } from '../lib/http.js';
import { GOOGLE_EVENTS } from '../config.js';
import { candidate, pacificDate, inWindow } from '../lib/event.js';
import { norm } from '../lib/text.js';

export const name = 'google_events';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
export const STATE_FILE = path.join(REPO_ROOT, 'data', 'discovery-serpapi-usage.json');
export const MIN_ACCOUNT_LEFT = 20;

// ---------- date parsing ----------
const MON = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
const MD_RE = /\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.?\s+(\d{1,2})\b/i;
const TIME_RE = /(\d{1,2})(?::(\d{2}))?\s*(a\.?m\.?|p\.?m\.?)?/i;
const pad = (n) => String(n).padStart(2, '0');

/** Parse a clock fragment like "7:30 PM", "8", "8 – 10 PM" pieces. Returns {h,m,ap}|null (ap 'a'|'p'|null). */
function clock(s) {
  const m = TIME_RE.exec(s || '');
  if (!m) return null;
  const h = Number(m[1]); const mi = m[2] ? Number(m[2]) : 0;
  if (h < 1 || h > 12 || mi > 59) return null;
  return { h, m: mi, ap: m[3] ? m[3][0].toLowerCase() : null };
}

/**
 * Parse SerpApi's date object, e.g. {start_date:'Dec 12', when:'Sat, Dec 12, 8 – 10 PM'}.
 * `from` ('YYYY-MM-DD') picks the year: the first year putting the date on or after `from`.
 * Returns { date:'YYYY-MM-DD', time:'HH:MM'|null, endTime:'HH:MM'|null } or null if no month/day is readable.
 */
export function parseWhen(dateObj, from) {
  const startDate = dateObj?.start_date || '';
  const when = dateObj?.when || '';
  const md = MD_RE.exec(startDate) || MD_RE.exec(when);
  if (!md) return null;
  const month = MON[md[1].toLowerCase().slice(0, 3)]; const day = Number(md[2]);
  const fromYear = Number(from.slice(0, 4));
  let date = `${fromYear}-${pad(month)}-${pad(day)}`;
  if (date < from) date = `${fromYear + 1}-${pad(month)}-${pad(day)}`;
  if (new Date(`${date}T12:00:00Z`).getUTCDate() !== day) return null; // e.g. Feb 30

  // Time: whatever follows the matched month/day inside `when`; a start with no am/pm borrows the end's.
  const idx = MD_RE.exec(when);
  let rest = idx ? when.slice(idx.index + idx[0].length) : when;
  rest = rest.replace(/^[\s,]+/, '');
  // a range such as "Dec 12 – 14" or "Dec 12 – Jan 3" has no clock time
  const parts = rest.split(/\s*[–—-]\s*/);
  let t = null; let endTime = null;
  if (parts[0] && /\d/.test(parts[0]) && !MD_RE.test(parts[0]) && (/[ap]\.?m/i.test(parts[0]) || /:/.test(parts[0]) || (parts[1] && /[ap]\.?m/i.test(parts[1])))) {
    const a = clock(parts[0]);
    const b = parts[1] && !MD_RE.test(parts[1]) ? clock(parts[1]) : null;
    if (a) {
      let ap = a.ap || (b && b.ap) || null;
      if (ap) {
        let h24 = (a.h % 12) + (ap === 'p' ? 12 : 0);
        if (!a.ap && b && b.ap) { // borrowed meridiem: if that puts the start after the end, flip it
          const e24 = (b.h % 12) + (b.ap === 'p' ? 12 : 0);
          if (h24 > e24) h24 += ap === 'p' ? -12 : 12; // 11 - 1 PM is 11 AM; 11 - 1 AM is 11 PM
        }
        t = `${pad(h24)}:${pad(a.m)}`;
        if (b && b.ap) { const e24 = (b.h % 12) + (b.ap === 'p' ? 12 : 0); if (e24 * 60 + b.m > h24 * 60 + a.m) endTime = `${pad(e24)}:${pad(b.m)}`; }
      }
    }
  }
  return { date, time: t, endTime };
}

// ---------- mapping ----------
/** Map one SerpApi events_results[] item to a CandidateEvent (or null if unusable). */
export function mapEvent(e, { from, phrase, sourceUrl }) {
  const w = parseWhen(e?.date, from);
  if (!w || !e?.title) return null;
  const addr = Array.isArray(e.address) ? e.address.map((x) => String(x)) : [];
  const cityPart = addr.length ? addr[addr.length - 1] : '';
  const city = (/^(.*?),\s*[A-Z]{2}\b/.exec(cityPart) || [])[1] || '';
  const street = addr.length >= 3 ? addr.slice(1, -1).join(', ') : '';
  const url = e.link || (Array.isArray(e.ticket_info) && e.ticket_info.find((t) => t?.link)?.link) || '';
  return candidate({
    title: e.title, venue: e.venue?.name || addr[0] || '', address: street, city,
    startLocal: `${w.date}T${w.time || '00:00'}:00`, timeKnown: Boolean(w.time),
    endLocal: w.endTime ? `${w.date}T${w.endTime}:00` : null,
    url, sourceUrl, source: name, categoryHint: phrase,
    description: e.description || e.type || '', imageUrl: e.thumbnail || e.image || null,
    price: e.price || (Array.isArray(e.ticket_info) && e.ticket_info.find((t) => t?.price)?.price) || null,
  });
}

// ---------- budget guard (pure) ----------
export const monthKey = (now = new Date()) => pacificDate(0, now).slice(0, 7);

/** Roll the local counter to the current month (the plan resets monthly). */
export function currentState(state, now = new Date()) {
  const month = monthKey(now);
  const s = state && typeof state === 'object' ? state : {};
  return { month, searches: s.month === month ? Number(s.searches) || 0 : 0, lastSweepAt: s.lastSweepAt || null };
}

/** Should a fresh sweep start? Pure: depends only on state, config, now, flags. */
export function sweepDue(state, cfg, now = new Date(), { forceSweep = false } = {}) {
  if (forceSweep) return { due: true, reason: 'forced' };
  if (!state?.lastSweepAt) return { due: true, reason: 'no previous sweep' };
  const ageDays = (now.getTime() - new Date(state.lastSweepAt).getTime()) / 86400000;
  if (!(ageDays >= cfg.minDaysBetweenSweeps)) return { due: false, reason: `last sweep ${ageDays.toFixed(1)} days ago (< ${cfg.minDaysBetweenSweeps})` };
  return { due: true, reason: `last sweep ${ageDays.toFixed(1)} days ago` };
}

/** May one more charged call start? Pure. `accountLeft` is null when the balance could not be read. */
export function callAllowed(state, cfg, now = new Date(), accountLeft = null) {
  const s = currentState(state, now);
  if (s.searches >= cfg.monthlyCap) return { ok: false, reason: `local month count ${s.searches} reached the cap ${cfg.monthlyCap}` };
  if (accountLeft != null && accountLeft < MIN_ACCOUNT_LEFT) return { ok: false, reason: `account has ${accountLeft} searches left (< ${MIN_ACCOUNT_LEFT})` };
  return { ok: true, reason: '' };
}

// ---------- files ----------
function atomicWrite(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}
function readJson(file) { try { return JSON.parse(fs.readFileSync(file, 'utf-8')); } catch { return null; } }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function queryList(cfg = GOOGLE_EVENTS) {
  const out = [];
  for (const phrase of cfg.phrases) for (const city of cfg.cities) out.push({ phrase, city });
  return out;
}

export async function fetchEvents({ from, to, ctx }) {
  const key = requireKey('SERPAPI');
  const cfg = GOOGLE_EVENTS;
  const limits = ctx?.limits || {};
  const stateFile = ctx?.stateFile || STATE_FILE;
  const lastFile = path.join(ctx.cacheDir, 'google_events_last.json');
  const stats = { requests: 0, notes: [], searches: 0, noResults: 0, failures: 0 };
  const now = new Date();
  let state = currentState(readJson(stateFile), now);

  const due = sweepDue(state, cfg, now, { forceSweep: limits.forceSweep });
  if (!due.due) {
    const last = readJson(lastFile);
    if (!last || !Array.isArray(last.events)) throw new Error(`google_events: no sweep due (${due.reason}) but no saved sweep at ${lastFile}`);
    stats.notes.push(`no sweep: ${due.reason}; returned ${last.events.length} events saved from the sweep at ${last.sweptAt}`);
    return { events: last.events.filter((ev) => inWindow(ev, from, to)), stats };
  }

  // true remaining balance (free call)
  let accountLeft = null;
  try {
    const acct = await fetchJson(`https://serpapi.com/account.json?api_key=${encodeURIComponent(key)}`, { timeoutMs: 30000, retries: 1 });
    accountLeft = Number.isFinite(Number(acct.total_searches_left)) ? Number(acct.total_searches_left) : null;
  } catch (err) {
    if (err.status === 401) throw new Error('google_events: SerpApi rejected the key (401)');
    throw new Error(`google_events: cannot read SerpApi account balance, refusing to sweep blind: ${String(err.message).slice(0, 200)}`);
  }
  stats.accountLeftBefore = accountLeft;

  const capped = Number.isFinite(limits.maxSearches);
  let queries = queryList(cfg);
  // interleave so a capped sweep still spans phrases and cities
  if (capped) queries = queries.filter((_, i) => i % Math.max(1, Math.floor(queries.length / limits.maxSearches)) === 0).slice(0, limits.maxSearches);
  const gap = (Number.isFinite(limits.secondsBetweenCalls) ? limits.secondsBetweenCalls : cfg.secondsBetweenCalls) * 1000;

  const seen = new Set(); const events = [];
  let stopped = null;
  for (let i = 0; i < queries.length; i++) {
    const verdict = callAllowed(state, cfg, new Date(), accountLeft);
    if (!verdict.ok) { stopped = verdict.reason; break; }
    if (i > 0) await sleep(gap);
    const { phrase, city } = queries[i];
    const q = `${phrase} in ${city}`;
    const sourceUrl = `https://serpapi.com/search.json?engine=google_events&q=${encodeURIComponent(q)}&hl=en&gl=us`;
    // A "no results" answer is free and sometimes wrong (measured: the same queries return events on another
    // attempt), so retry it once after a pause. A retry that returns results is charged and counted like any search;
    // a retry that is empty again is free and not counted against the budget.
    let raw; let skip = false;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt === 1) { stats.retries = (stats.retries || 0) + 1; await sleep(gap); }
      try {
        raw = await fetchJson(`${sourceUrl}&api_key=${encodeURIComponent(key)}`, { timeoutMs: 60000, retries: 0 });
      } catch (err) {
        if (err.status === 401) throw new Error('google_events: SerpApi rejected the key (401)');
        if (err.status === 429) { stopped = 'HTTP 429 from SerpApi'; skip = true; break; }
        stats.failures++; stats.notes.push(`search failed (${q}): ${String(err.message).slice(0, 160)}`); skip = true; break;
      }
      if (raw?.error) {
        if (/hasn't returned any results/i.test(raw.error)) {
          if (attempt === 0) continue;
          stats.noResults++; skip = true; break; // empty twice: free, not an error
        }
        stats.failures++; stats.notes.push(`search error (${q}): ${String(raw.error).slice(0, 160)}`); skip = true; break;
      }
      if (attempt === 1) stats.retryRecovered = (stats.retryRecovered || 0) + 1;
      break;
    }
    if (stopped) break;
    if (skip) continue;
    stats.searches++; stats.requests++;
    state = { ...state, searches: state.searches + 1 };
    if (accountLeft != null) accountLeft--;
    atomicWrite(stateFile, JSON.stringify(state));
    for (const item of raw?.events_results || []) {
      const ev = mapEvent(item, { from, phrase, sourceUrl });
      if (!ev || !inWindow(ev, from, to)) continue;
      const k = `${norm(ev.title)}|${ev.startLocal}|${norm(ev.venue)}`;
      if (seen.has(k)) continue;
      seen.add(k); events.push(ev);
    }
  }
  if (stopped) stats.notes.push(`sweep stopped early: ${stopped}`);
  if (stats.searches === 0 && stopped) throw new Error(`google_events: no search could run: ${stopped}`);
  if (stats.searches === 0 && stats.failures > 0 && stats.noResults === 0) throw new Error(`google_events: every search failed; first: ${stats.notes[0]}`);

  if (!capped) {
    state = { ...state, lastSweepAt: new Date().toISOString() };
    atomicWrite(stateFile, JSON.stringify(state));
    atomicWrite(lastFile, JSON.stringify({ sweptAt: state.lastSweepAt, complete: !stopped, window: { from, to }, events }));
  } else stats.notes.push('capped test sweep: lastSweepAt and google_events_last.json left untouched');
  stats.accountLeftAfter = accountLeft;
  return { events, stats };
}
