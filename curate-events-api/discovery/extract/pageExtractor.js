/**
 * discovery/extract/pageExtractor.js
 * Turns the text of one web page (a search result) into verified event records with a model, then
 * checks every claim deterministically so the model cannot invent an event, date or time.
 *
 *   extractPage({ url, title, text, from, to, ctx }) -> [{ title, venue, city, dates[], time, evidence, url }]
 *   expand(extracted, { source, sourceUrl })          -> CandidateEvent[] (one per date, via lib/event.js)
 *
 * Checks after the model answers (an event failing any is dropped and counted in `stats`):
 *   - evidence: must appear verbatim in the page text (case/punctuation/whitespace-insensitive), >= 12 chars
 *   - dates: only YYYY-MM-DD dates inside [from, to] are kept (an event with none left is dropped)
 *   - run_through: kept only as a real date on/after the first date; then the event is ONE candidate on its first
 *     date with description "Runs through YYYY-MM-DD." (a range is never expanded into one event per day)
 *   - bay_area must be true; ongoing must be false
 *   - time is kept only if it literally appears in the page text ("7:30 pm", "19:30", "7pm", "noon" ...)
 *   - event_url is kept only if that link literally appears in the page text
 *
 * Inputs : page text passed in; model calls via discovery/extract/llm.js (OpenRouter)
 * Outputs: cache file per page, atomic write:
 *   <ctx.cacheDir>/pages/<sha256(PROMPT_VERSION|from|to|text)>.json   (ctx.cacheDir is normally
 *   /Users/arjundivecha/Dropbox/AAA Backup/A Working/Curate-My-World Squirtle/data/discovery-cache)
 * A cache hit makes no model call. Failures are never cached; extractPage throws and the caller counts it.
 */
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { chatJson } from './llm.js';
import { SEARCH, EXTRACT } from '../config.js';
import { candidate, pacificDate } from '../lib/event.js';

export const stats = {
  pages: 0, cacheHits: 0, modelCalls: 0, eventsKept: 0,
  droppedEvidence: 0, droppedDate: 0, droppedArea: 0, droppedOngoing: 0,
  timesKept: 0, timesRejected: 0, failures: 0,
};

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

/** Bump when the extraction prompt or output shape changes: it is part of the page-cache key, so old entries are not reused. */
export const PROMPT_VERSION = 'v2-run-through';

/** True for a real calendar date written YYYY-MM-DD. */
export function realDate(d) {
  if (!DATE_RE.test(d)) return false;
  const [y, m, day] = d.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, day));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === day;
}

/** Normalise for verbatim matching: lower-case, punctuation to spaces, collapsed whitespace. */
export const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();

/** True when the (already normalised) haystack literally contains the evidence snippet. */
export function evidenceOk(evidence, hayNorm) {
  const n = norm(evidence);
  return n.length >= 12 && hayNorm.includes(n);
}

/** True when a 24-hour 'HH:MM' start time appears in the text in a common written form. */
export function timeLiteral(hhmm, text) {
  const m0 = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm || ''));
  if (!m0) return false;
  const h = Number(m0[1]); const m = Number(m0[2]);
  if (h > 23 || m > 59) return false;
  const h12 = h % 12 || 12; const ap = h < 12 ? 'a' : 'p'; const mm = String(m).padStart(2, '0');
  const pats = [`\\b${h12}:${mm}\\s*${ap}\\.?m`, `\\b${String(h).padStart(2, '0')}:${mm}\\b`, `\\b${h12}:${mm}\\b`];
  if (m === 0) pats.push(`\\b${h12}\\s*${ap}\\.?m\\b`, `\\b${h12}\\s*${ap}\\b`);
  if (h === 12 && m === 0) pats.push('\\bnoon\\b');
  return pats.some((p) => new RegExp(p, 'i').test(text));
}

const longDate = (d) => { const [y, m, day] = d.split('-').map(Number); return `${MONTHS[m - 1]} ${day}, ${y}`; };

/** The natural-language window text shared with the search adapters: "between December 6 and January 5, 2027". */
export function windowText(from, to) {
  const [, m1, d1] = from.split('-').map(Number);
  return `between ${MONTHS[m1 - 1]} ${d1} and ${longDate(to)}`;
}

function systemPrompt(from, to, today) {
  return `You extract events from one web page for an events calendar. Return ONLY JSON:
{"events":[{"title":str,"venue":str,"city":str,"dates":["YYYY-MM-DD",...],"run_through":"YYYY-MM-DD" or null,"time":"HH:MM" or null,"event_url":str or null,"bay_area":bool,"ongoing":bool,"evidence":str}]}
Today is ${today}. The window is ${from} to ${to} inclusive (${windowText(from, to)}).
Rules:
- Include only events with at least one occurrence on a date inside the window. "dates" lists only dates the page explicitly supports as occurrence dates inside the window: a listed performance date, or the date of a single-day event. Never fill in a date the page does not state.
- A run or festival described only as a range ("Now - December 27", "through Jan 3", "Dec 5-28") with no per-day performance schedule is ONE event: put just its first in-window date in "dates" (today, ${today}, for a run that has already started) and put the run's end date in "run_through" (YYYY-MM-DD). Never list a date for each day of a range. If the page does list the performance dates, list those in "dates" and set "run_through" to null.
- "time" is the start time the page states for the event, as 24-hour "HH:MM", or null when the page states none. Never guess a time. If several showtimes are listed, give the EARLIEST one for the first date in "dates".
- "event_url" is the event's own link if the page text shows one, otherwise null. Never invent a link.
- "ongoing" is true only for open-ended things such as an exhibition simply on view, with no specific happening (opening, talk, performance) in the window.
- "bay_area" is true only if the venue is in the nine-county San Francisco Bay Area (San Francisco, Alameda, Contra Costa, Marin, Napa, San Mateo, Santa Clara, Solano, Sonoma).
- "evidence" must be an exact, verbatim snippet (20-150 characters) copied from the page that shows this event's title or its date. Do not paraphrase.
- Never invent an event, venue or date. If the year is not stated, use the current listing year (${today.slice(0, 4)}, or the next year for dates that would otherwise be in the past) only when the page is clearly a current listing. If nothing qualifies return {"events":[]}.
- At most ${EXTRACT.maxEventsPerPage} events.`;
}

/** Keep an event link only if it literally appears in the page text (resolved against the page URL if relative). */
function checkedUrl(u, text, pageUrl) {
  if (typeof u !== 'string' || !u.trim()) return null;
  const s = u.trim().replace(/[).,;]+$/, '');
  if (!text.includes(s)) return null;
  try { return new URL(s, /^https?:/.test(pageUrl || '') ? pageUrl : undefined).href; } catch { return null; }
}

/** Pure post-model validation. Returns { events, drops } so tests need no network. */
export function validate(rawEvents, { text, title = '', url = '', from, to }) {
  const hay = norm(`${text} ${title}`);
  const drops = { evidence: 0, date: 0, area: 0, ongoing: 0, timesKept: 0, timesRejected: 0 };
  const events = [];
  for (const e of Array.isArray(rawEvents) ? rawEvents.slice(0, EXTRACT.maxEventsPerPage) : []) {
    if (!e || typeof e !== 'object' || !String(e.title || '').trim()) continue;
    if (!evidenceOk(e.evidence, hay)) { drops.evidence++; continue; }
    const dates0 = [...new Set((Array.isArray(e.dates) ? e.dates : []).filter((d) => typeof d === 'string' && DATE_RE.test(d) && d >= from && d <= to))].sort().slice(0, 31);
    if (!dates0.length) { drops.date++; continue; }
    // run_through must be a real date on or after the first occurrence, else the field is dropped.
    const rt = typeof e.run_through === 'string' && realDate(e.run_through) && e.run_through >= dates0[0] ? e.run_through : null;
    const dates = rt ? [dates0[0]] : dates0;   // a range-only run is one event on its first date, never one per day
    if (e.bay_area !== true) { drops.area++; continue; }
    if (e.ongoing !== false) { drops.ongoing++; continue; }
    let time = null;
    if (e.time != null && e.time !== '') {
      if (timeLiteral(e.time, text)) { time = `${String(e.time).split(':')[0].padStart(2, '0')}:${String(e.time).split(':')[1]}`; drops.timesKept++; } else drops.timesRejected++;
    }
    events.push({
      title: String(e.title).replace(/\s+/g, ' ').trim(), venue: String(e.venue || '').trim(), city: String(e.city || '').trim(),
      dates, runThrough: rt, time, evidence: String(e.evidence).replace(/\s+/g, ' ').trim(), url: checkedUrl(e.event_url, text, url),
    });
  }
  return { events, drops };
}

function cachePath(ctx, key) { return path.join(ctx.cacheDir, 'pages', `${key}.json`); }

function atomicWrite(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}

/** Extract verified events from one page. Throws if the model call fails (the caller counts it). */
export async function extractPage({ url, title, text, from, to, ctx }) {
  const body = String(text || '').slice(0, SEARCH.maxCharsPerPage);
  if (body.length < 80) return [];
  stats.pages++;
  const key = crypto.createHash('sha256').update(`${PROMPT_VERSION}|${from}|${to}|${body}`).digest('hex');
  const file = ctx?.cacheDir ? cachePath(ctx, key) : null;
  if (file && fs.existsSync(file)) {
    try {
      const hit = JSON.parse(fs.readFileSync(file, 'utf-8'));
      if (Array.isArray(hit.events)) { stats.cacheHits++; stats.eventsKept += hit.events.length; return hit.events; }
    } catch { /* corrupt cache entry: fall through and re-extract */ }
  }
  let answer;
  try {
    stats.modelCalls++;
    answer = await chatJson({
      system: systemPrompt(from, to, pacificDate()),
      user: `URL: ${url || ''}\nTITLE: ${title || ''}\n\nPAGE TEXT:\n${body}`,
      maxTokens: 16000,
    });
  } catch (err) { stats.failures++; throw err; }
  const { events, drops } = validate(answer?.events, { text: body, title, url, from, to });
  stats.droppedEvidence += drops.evidence; stats.droppedDate += drops.date; stats.droppedArea += drops.area; stats.droppedOngoing += drops.ongoing;
  stats.timesKept += drops.timesKept; stats.timesRejected += drops.timesRejected; stats.eventsKept += events.length;
  if (file) atomicWrite(file, JSON.stringify({ url, from, to, extractedAt: new Date().toISOString(), events }));
  return events;
}

/** One CandidateEvent per date. An unstated time becomes T00:00:00 with timeKnown false. */
export function expand(extracted, { source, sourceUrl }) {
  const out = [];
  for (const e of extracted || []) {
    for (const d of e.dates) {
      const c = candidate({
        title: e.title, venue: e.venue, city: e.city, address: e.address, url: e.url || '', sourceUrl, source,
        startLocal: `${d}T${e.time || '00:00'}:00`, timeKnown: Boolean(e.time), categoryHint: null, evidence: e.evidence,
        description: e.runThrough ? `Runs through ${e.runThrough}.` : '',
      });
      if (c) out.push(c);
    }
  }
  return out;
}
