/**
 * discovery/extract/searchCommon.js
 * Shared driver for the web-search sources (sources/exa.js, sources/parallel.js): builds the
 * category x area x window query list from config.SEARCH, runs the searches, de-duplicates result
 * pages by URL, extracts each unique page once over the whole pipeline window, and returns
 * CandidateEvents with categoryHint null (categories are assigned later from content).
 * Inputs : config.SEARCH, config.CATEGORIES; a provider `search(query)` function returning
 *          { pages:[{url,title,text}], cost?, usage? }
 * Outputs: no files of its own; extraction caches under <ctx.cacheDir>/pages/ (see pageExtractor.js)
 */
import { CATEGORIES, SEARCH } from '../config.js';
import { pacificDate } from '../lib/event.js';
import { mapLimit } from '../lib/http.js';
import { extractPage, expand, windowText, stats as extractStats } from './pageExtractor.js';
import { EXTRACT } from '../config.js';

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const addDays = (from, n) => pacificDate(n, new Date(`${from}T12:00:00Z`));

/** Natural-language query used in the bake-off: "<subject> in <area> between <Month D> and <Month D, YYYY>, with venue, date and time". */
export function buildQueries(from, to) {
  const qs = [];
  for (const [cat, subject] of Object.entries(CATEGORIES)) {
    for (const [areaKey, area] of Object.entries(SEARCH.areas)) {
      for (const [a, b] of SEARCH.windows) {
        const wFrom = addDays(from, a);
        if (wFrom > to) continue;
        const wTo = addDays(from, b) > to ? to : addDays(from, b);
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

export async function runSearchSource({ name, from, to, ctx, search, stats }) {
  let queries = buildQueries(from, to);
  const cap = ctx?.limits?.maxSearches;
  if (Number.isFinite(cap)) queries = queries.slice(0, cap);
  Object.assign(stats, { searches: 0, searchFailures: 0, pagesSeen: 0, pagesUnique: 0, extractFailures: 0, notes: stats.notes || [] });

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
  const list = [...pages.values()];
  await mapLimit(list, EXTRACT.concurrency, async (p) => {
    try {
      const ex = await extractPage({ url: p.url, title: p.title, text: p.text, from, to, ctx });
      events.push(...expand(ex, { source: name, sourceUrl: p.url }));
    } catch (err) {
      stats.extractFailures++;
      if (stats.notes.length < 25) stats.notes.push(`extract failed ${p.url}: ${String(err.message).slice(0, 160)}`);
    }
  });
  stats.extract = { ...extractStats };
  return { events, stats };
}
