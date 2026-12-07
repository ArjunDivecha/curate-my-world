/**
 * discovery/sources/parallel.js
 * Web-search source: Parallel Search API (GA endpoint POST https://api.parallel.ai/v1/search,
 * replacing the deprecated /v1beta/search used in the bake-off). One search per category x area x
 * window (config.SEARCH); excerpts are LLM-extracted and fact-checked by extract/pageExtractor.js.
 * Request body: { objective (goal sentence), search_queries (2 short keyword queries), mode: 'fast',
 *   max_chars_total, advanced_settings: { max_results } }   (header x-api-key; key never logged)
 * Inputs : PARALLEL_API_KEY; config.SEARCH / config.CATEGORIES
 * Outputs: none directly; page extraction cache under <ctx.cacheDir>/pages/
 * stats.usage aggregates the `usage` items Parallel returns per call.
 * ctx.limits.maxSearches (number) caps the number of searches (testing); ctx.limits.forceSweep ignores the cadence.
 * Cadence: searches run at most once every config.SEARCH.minDaysBetweenSweeps days; otherwise the last sweep's
 * candidates are returned. State and files written by extract/searchCommon.js, all under ctx.cacheDir
 * (/Users/arjundivecha/Dropbox/AAA Backup/A Working/Curate-My-World Squirtle/data/discovery-cache/):
 * search_state.json, parallel_last.json, parallel_pages.json (see that file's header).
 */
import { requireKey } from '../lib/env.js';
import { fetchJson } from '../lib/http.js';
import { SEARCH } from '../config.js';
import { runSearchSource } from '../extract/searchCommon.js';

export const name = 'parallel';
export const MODE = 'fast';

export async function fetchEvents({ from, to, ctx }) {
  const key = requireKey('PARALLEL');
  const stats = { requests: 0, notes: [], mode: MODE, endpoint: '/v1/search', usage: {} };
  const search = async ({ query, keywords }) => {
    const raw = await fetchJson('https://api.parallel.ai/v1/search', {
      method: 'POST', headers: { 'x-api-key': key }, timeoutMs: 120000,
      body: {
        objective: `Find specific upcoming events: ${query}`,
        search_queries: keywords,
        mode: MODE,
        max_chars_total: SEARCH.resultsPerQuery * SEARCH.maxCharsPerPage,
        advanced_settings: { max_results: SEARCH.resultsPerQuery },
      },
    });
    for (const u of raw.usage || []) stats.usage[u.name] = (stats.usage[u.name] || 0) + (Number(u.count) || 0);
    return {
      pages: (raw.results || []).map((r) => ({
        url: r.url, title: r.title || '',
        text: (Array.isArray(r.excerpts) ? r.excerpts.join('\n') : String(r.excerpts || '')).slice(0, SEARCH.maxCharsPerPage),
      })),
    };
  };
  return runSearchSource({ name, from, to, ctx, search, stats });
}
