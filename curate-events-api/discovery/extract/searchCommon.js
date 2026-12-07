/**
 * discovery/extract/searchCommon.js
 * Shared driver for the web-search sources (sources/exa.js, sources/parallel.js): builds the
 * category x area x window query list from config.SEARCH, runs the searches, de-duplicates result
 * pages by URL, extracts each unique page once over the whole pipeline window, and returns
 * CandidateEvents with categoryHint null (categories are assigned later from content).
 *
 * Search is a way to FIND listing pages, not the nightly feed, so it runs at most once every
 * config.SEARCH.minDaysBetweenSweeps days (a "sweep"). Between sweeps the previous sweep's events are
 * returned, re-filtered to the current window (same pattern as sources/google_events.js).
 * Only the config.SEARCH.windows that start inside from..to are queried; the last is clipped to `to`.
 *
 * Inputs : config.SEARCH, config.CATEGORIES; a provider `search(query)` function returning
 *          { pages:[{url,title,text}], cost?, usage? }; ctx.cacheDir; ctx.limits (testing):
 *          maxSearches (caps the sweep), forceSweep (ignore the cadence)
 * Outputs (all under ctx.cacheDir, normally
 *   /Users/arjundivecha/Dropbox/AAA Backup/A Working/Curate-My-World Squirtle/data/discovery-cache/):
 *   search_state.json      { exa:{lastSweepAt}, parallel:{lastSweepAt} }   atomic write, uncapped sweeps only
 *   <source>_last.json     { sweptAt, window, events }   candidates of the last full sweep
 *   <source>_pages.json    { sweptAt, window, pages:[{url,domain,events,title}] }  every unique result
 *                          page and how many events were kept from it; reviewed to grow the registry
 *   pages/<hash>.json      page extraction cache (see pageExtractor.js)
 * A sweep capped by ctx.limits.maxSearches writes none of the three state/last/pages files.
 */
import fs from 'fs';
import path from 'path';
import { CATEGORIES, SEARCH } from '../config.js';
import { pacificDate, inWindow } from '../lib/event.js';
import { domainOf } from '../lib/domain.js';
import { mapLimit } from '../lib/http.js';
import { extractPage, expand, windowText, stats as extractStats } from './pageExtractor.js';
import { EXTRACT } from '../config.js';

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const addDays = (from, n) => pacificDate(n, new Date(`${from}T12:00:00Z`));

/**
 * The config.SEARCH.windows that start inside from..to, as absolute dates, the last one clipped to `to`.
 * A 14-day run (from..from+13) gives two windows; a 30-day run gives four.
 * @returns {Array<[string,string]>} [[windowFrom, windowTo], ...]
 */
export function selectWindows(from, to, windows = SEARCH.windows) {
  const out = [];
  for (const [a, b] of windows) {
    const wFrom = addDays(from, a);
    if (wFrom > to) continue;
    const wEnd = addDays(from, b);
    out.push([wFrom, wEnd > to ? to : wEnd]);
  }
  return out;
}

/** Natural-language query used in the bake-off: "<subject> in <area> between <Month D> and <Month D, YYYY>, with venue, date and time". */
export function buildQueries(from, to) {
  const qs = [];
  for (const [cat, subject] of Object.entries(CATEGORIES)) {
    for (const [areaKey, area] of Object.entries(SEARCH.areas)) {
      for (const [wFrom, wTo] of selectWindows(from, to)) {
        // `keywords` = short keyword queries for engines that want them (Parallel); `query` = the natural-language form.
        const place = area.split(/,| or /)[0].trim();
        const month = MONTHS[Number(wFrom.split('-')[1]) - 1];
        qs.push({
          cat, area: areaKey, query: `${subject} in ${area} ${windowText(wFrom, wTo)}, with venue, date and time`,
          keywords: [`${subject.split(/ and |,/)[0]} ${place} ${month}`, `${cat} events calendar ${place} ${month} ${wFrom.slice(0, 4)}`],
        });
      }
    }
  }
  return qs;
}

// ---------- weekly cadence ----------
/**
 * Should this source run its searches now? Pure: depends only on its saved state, the config, now and flags.
 * @param {{lastSweepAt?:string|null}|undefined} state  this source's entry in search_state.json
 * @returns {{due:boolean, reason:string}}
 */
export function searchSweepDue(state, cfg = SEARCH, now = new Date(), { forceSweep = false } = {}) {
  if (forceSweep) return { due: true, reason: 'forced' };
  if (!state?.lastSweepAt) return { due: true, reason: 'no previous sweep' };
  const ageDays = (now.getTime() - new Date(state.lastSweepAt).getTime()) / 86400000;
  if (!Number.isFinite(ageDays)) return { due: true, reason: 'unreadable lastSweepAt' };
  if (ageDays < cfg.minDaysBetweenSweeps) return { due: false, reason: `last sweep ${ageDays.toFixed(1)} days ago (< ${cfg.minDaysBetweenSweeps})` };
  return { due: true, reason: `last sweep ${ageDays.toFixed(1)} days ago` };
}

function readJson(file) { try { return JSON.parse(fs.readFileSync(file, 'utf-8')); } catch { return null; } }
function atomicWrite(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}
/** Read-modify-write of one source's entry, so exa and parallel finishing together cannot lose each other's update. */
function saveSweepState(file, source, entry) {
  const cur = readJson(file);
  atomicWrite(file, JSON.stringify({ ...(cur && typeof cur === 'object' ? cur : {}), [source]: entry }, null, 2));
}

export async function runSearchSource({ name, from, to, ctx, search, stats }) {
  stats.notes = stats.notes || [];
  const limits = ctx?.limits || {};
  const stateFile = path.join(ctx.cacheDir, 'search_state.json');
  const lastFile = path.join(ctx.cacheDir, `${name}_last.json`);
  const pagesFile = path.join(ctx.cacheDir, `${name}_pages.json`);

  const due = searchSweepDue(readJson(stateFile)?.[name], SEARCH, new Date(), { forceSweep: limits.forceSweep });
  if (!due.due) {
    const last = readJson(lastFile);
    if (!last || !Array.isArray(last.events)) throw new Error(`${name}: no sweep due (${due.reason}) but no saved sweep at ${lastFile}`);
    stats.notes.push(`no sweep: ${due.reason}; returned ${last.events.length} candidates saved from the sweep at ${last.sweptAt}`);
    stats.sweep = 'skipped';
    stats.requests = 0;
    return { events: last.events.filter((ev) => inWindow(ev, from, to)), stats };
  }

  let queries = buildQueries(from, to);
  const cap = limits.maxSearches;
  const capped = Number.isFinite(cap);
  if (capped) queries = queries.slice(0, cap);
  Object.assign(stats, { sweep: capped ? 'capped' : 'full', searches: 0, searchFailures: 0, pagesSeen: 0, pagesUnique: 0, extractFailures: 0 });

  const pages = new Map();
  const results = await mapLimit(queries, SEARCH.concurrency, async (q) => {
    try { return { q, r: await search(q) }; } catch (err) { return { q, err }; }
  });
  for (const { q, r, err } of results) {
    if (err) { stats.searchFailures++; stats.notes.push(`search failed (${q.cat}/${q.area}): ${String(err.message).slice(0, 200)}`); continue; }
    stats.searches++;
    for (const p of r.pages) {
      stats.pagesSeen++;
      if (p.url && !pages.has(p.url)) pages.set(p.url, p);
    }
  }
  if (queries.length && stats.searches === 0) throw new Error(`${name}: every search failed; first: ${stats.notes[0] || 'unknown'}`);
  stats.pagesUnique = pages.size;
  stats.requests = stats.searches;

  const events = [];
  const keptByUrl = new Map();
  const list = [...pages.values()];
  await mapLimit(list, EXTRACT.concurrency, async (p) => {
    try {
      const ex = await extractPage({ url: p.url, title: p.title, text: p.text, from, to, ctx });
      const evs = expand(ex, { source: name, sourceUrl: p.url });
      keptByUrl.set(p.url, evs.length);
      events.push(...evs);
    } catch (err) {
      stats.extractFailures++;
      if (stats.notes.length < 25) stats.notes.push(`extract failed ${p.url}: ${String(err.message).slice(0, 160)}`);
    }
  });
  stats.extract = { ...extractStats };

  if (!capped) {
    const sweptAt = new Date().toISOString();
    const window = { from, to };
    atomicWrite(pagesFile, JSON.stringify({
      sweptAt, window,
      pages: list.map((p) => ({ url: p.url, domain: domainOf(p.url), events: keptByUrl.get(p.url) ?? 0, title: p.title || '' })),
    }, null, 2));
    atomicWrite(lastFile, JSON.stringify({ sweptAt, window, complete: stats.searchFailures === 0, events }));
    // A sweep with failed searches is saved (its pages and events are real) but does not start the weekly clock.
    if (stats.searchFailures === 0) saveSweepState(stateFile, name, { lastSweepAt: sweptAt });
    else stats.notes.push(`${stats.searchFailures} searches failed: sweep saved but lastSweepAt not set, so the next run sweeps again`);
  } else stats.notes.push('capped test sweep: search_state.json, last and pages files left untouched');
  return { events, stats };
}
