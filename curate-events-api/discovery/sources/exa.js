/**
 * discovery/sources/exa.js
 * Web-search source: Exa. One search per category x area x window (config.SEARCH), page text
 * returned with each result, LLM-extracted and fact-checked by extract/pageExtractor.js.
 * API: POST https://api.exa.ai/search  (header x-api-key; key from lib/env.js, never logged)
 * Inputs : EXA_API_KEY; config.SEARCH / config.CATEGORIES
 * Outputs: none directly; page extraction cache under <ctx.cacheDir>/pages/
 * stats.costDollars sums the costDollars.total Exa reports per search.
 * ctx.limits.maxSearches (number) caps the number of searches (testing); ctx.limits.forceSweep ignores the cadence.
 * Cadence: searches run at most once every config.SEARCH.minDaysBetweenSweeps days; otherwise the last sweep's
 * candidates are returned. State and files written by extract/searchCommon.js, all under ctx.cacheDir
 * (/Users/arjundivecha/Dropbox/AAA Backup/A Working/Curate-My-World Squirtle/data/discovery-cache/):
 * search_state.json, exa_last.json, exa_pages.json (see that file's header).
 */
import { requireKey } from '../lib/env.js';
import { fetchJson } from '../lib/http.js';
import { SEARCH } from '../config.js';
import { runSearchSource } from '../extract/searchCommon.js';

export const name = 'exa';

export async function fetchEvents({ from, to, ctx }) {
  const key = requireKey('EXA');
  const stats = { requests: 0, notes: [], costDollars: 0 };
  const search = async ({ query }) => {
    const raw = await fetchJson('https://api.exa.ai/search', {
      method: 'POST', headers: { 'x-api-key': key }, timeoutMs: 120000,
      body: { query, numResults: SEARCH.resultsPerQuery, type: 'auto', contents: { text: { maxCharacters: SEARCH.maxCharsPerPage } } },
    });
    stats.costDollars += Number(raw?.costDollars?.total) || 0;
    return { pages: (raw.results || []).map((r) => ({ url: r.url, title: r.title || '', text: r.text || '' })) };
  };
  const out = await runSearchSource({ name, from, to, ctx, search, stats });
  stats.costDollars = Math.round(stats.costDollars * 10000) / 10000;
  return out;
}
