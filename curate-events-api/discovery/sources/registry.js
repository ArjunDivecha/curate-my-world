/**
 * discovery/sources/registry.js
 * Source: the curated listing-site registry. On every run it re-reads the listing pages of every
 * domain marked `trust: 'trusted'` in the registry, instead of rediscovering them through web search.
 *
 * Flow per run:
 *   1. load the registry (a missing or unreadable file THROWS), take up to config.REGISTRY.maxPagesPerDomain
 *      `urls` of each trusted domain; skip URLs that are plainly date-stamped before `from`
 *   2. get each page's text with Exa's contents endpoint (many sites refuse a plain fetch):
 *        POST https://api.exa.ai/contents   header x-api-key (key from lib/env.js, never logged)
 *        { urls:[<=10], text:{ maxCharacters: config.SEARCH.maxCharsPerPage }, maxAgeHours: 24, livecrawlTimeout: 30000 }
 *      maxAgeHours 24 = a cached copy younger than a day is used, older ones are crawled live, so a nightly
 *      run sees listings at most a day old. If Exa returns no usable text for a URL, fall back to a direct
 *      fetch of the page stripped to text with node-html-parser. A URL that fails both is noted and skipped.
 *   3. extractPage() (same LLM extractor and page cache as the search sources) over from..to
 *   4. return CandidateEvents with source 'registry', sourceUrl = the page URL, categoryHint null
 * If every page fails, or the registry has no trusted pages, the adapter throws.
 *
 * Inputs : EXA_API_KEY (lib/env.js); registry file
 *            ctx.limits.registryFile, else /Users/arjundivecha/Dropbox/AAA Backup/A Working/Curate-My-World Squirtle/data/discovery-source-registry.json
 *            shape { updatedAt, domains: { "<domain>": { trust, kind, urls:[...], note } } }
 *          config.REGISTRY, config.SEARCH.maxCharsPerPage
 *          ctx.limits (testing): registryFile, maxPages (cap on pages requested)
 * Outputs: none directly; page extraction cache under <ctx.cacheDir>/pages/ (see extract/pageExtractor.js)
 * stats: domains, pagesRequested, pagesFetched {exa, direct}, pagesFailed, pagesSkippedPast, extractFailures,
 *        events, costDollars (sum of Exa costDollars.total), extract (this run's extractor counters).
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { parse as parseHtml } from 'node-html-parser';
import { requireKey } from '../lib/env.js';
import { fetchJson, fetchText, mapLimit } from '../lib/http.js';
import { domainOf } from '../lib/domain.js';
import { REGISTRY, SEARCH, EXTRACT } from '../config.js';
import { extractPage, expand, stats as extractStats } from '../extract/pageExtractor.js';

export const name = 'registry';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
export const EXA_BATCH = 10;          // URLs per /contents call (API allows 100; small batches keep one slow page from stalling many)
export const MAX_AGE_HOURS = 24;
export const LIVECRAWL_TIMEOUT_MS = 30000;
const MIN_TEXT = 200;                 // below this a fetched page is treated as "no text"

// ---------- registry ----------
/** Load and shape-check the registry file. Throws if it is missing or malformed. */
export function loadRegistry(file) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf-8'); } catch (err) { throw new Error(`registry: cannot read registry file ${file}: ${err.code || err.message}`); }
  let reg;
  try { reg = JSON.parse(raw); } catch (err) { throw new Error(`registry: ${file} is not valid JSON: ${err.message}`); }
  if (!reg || typeof reg !== 'object' || !reg.domains || typeof reg.domains !== 'object') throw new Error(`registry: ${file} has no "domains" object`);
  return reg;
}

/**
 * Pages to read: for every trusted domain, its first `maxPerDomain` valid http(s) urls (duplicates removed).
 * @returns {Array<{domain:string,url:string}>}
 */
export function trustedPages(reg, maxPerDomain = REGISTRY.maxPagesPerDomain) {
  const out = []; const seen = new Set();
  for (const [domain, d] of Object.entries(reg?.domains || {})) {
    if (d?.trust !== 'trusted' || !Array.isArray(d.urls)) continue;
    let n = 0;
    for (const url of d.urls) {
      if (n >= maxPerDomain) break;
      if (typeof url !== 'string' || !/^https?:\/\//i.test(url) || seen.has(url)) continue;
      seen.add(url); out.push({ domain, url }); n++;
    }
  }
  return out;
}

const validYmd = (y, m, d) => {
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
};

/**
 * The full date a URL path is stamped with, as 'YYYY-MM-DD', or null. Recognises /2026/11/14/, 2026-11-14 and
 * 11-14-2026 (the form sfstation.com uses) in the path only, never the query string.
 */
export function urlDate(url) {
  let p;
  try { p = new URL(url).pathname; } catch { return null; }
  let m = /(?:^|[^0-9])(20\d{2})[-/](\d{2})[-/](\d{2})(?![0-9])/.exec(p);
  if (m && validYmd(+m[1], +m[2], +m[3])) return `${m[1]}-${m[2]}-${m[3]}`;
  m = /(?:^|[^0-9])(\d{2})-(\d{2})-(20\d{2})(?![0-9])/.exec(p);
  if (m && validYmd(+m[3], +m[1], +m[2])) return `${m[3]}-${m[1]}-${m[2]}`;
  return null;
}

/** True when the URL is plainly date-stamped earlier than `from`: it can only list past events. */
export function isPastDatedUrl(url, from) {
  const d = urlDate(url);
  return d !== null && d < from;
}

// ---------- page text ----------
const normUrl = (u) => String(u || '').trim().replace(/^https?:\/\/(www\.)?/i, '').replace(/[#?].*$/, '').replace(/\/+$/, '').toLowerCase();

/** Visible text of an HTML page: scripts, styles and hidden markup removed, whitespace collapsed. */
export function htmlToText(html) {
  const root = parseHtml(String(html || ''), { blockTextElements: { script: false, style: false, noscript: false } });
  for (const el of root.querySelectorAll('script, style, noscript, template, svg, iframe')) el.remove();
  const title = (root.querySelector('title')?.text || '').trim();
  const body = (root.querySelector('body') || root).structuredText || '';
  return { title, text: body.replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim() };
}

/** One Exa /contents call for a batch of URLs. Returns Map(normUrl -> {title,text,source}), plus cost. */
async function exaContents(urls, key) {
  const raw = await fetchJson('https://api.exa.ai/contents', {
    method: 'POST', headers: { 'x-api-key': key }, timeoutMs: 180000,
    body: { urls, text: { maxCharacters: SEARCH.maxCharsPerPage }, maxAgeHours: MAX_AGE_HOURS, livecrawlTimeout: LIVECRAWL_TIMEOUT_MS },
  });
  const srcById = new Map((raw.statuses || []).map((s) => [normUrl(s.id), s]));
  const got = new Map();
  for (const r of raw.results || []) {
    const text = String(r.text || '');
    const entry = { title: r.title || '', text, status: srcById.get(normUrl(r.url)) || srcById.get(normUrl(r.id)) || null };
    got.set(normUrl(r.url), entry);
    if (r.id) got.set(normUrl(r.id), entry);
  }
  return { got, cost: Number(raw?.costDollars?.total) || 0, statuses: raw.statuses || [] };
}

export async function fetchEvents({ from, to, ctx }) {
  const limits = ctx?.limits || {};
  const file = limits.registryFile || path.join(REPO_ROOT, REGISTRY.file);
  const reg = loadRegistry(file);
  let pages = trustedPages(reg);
  const stats = {
    requests: 0, notes: [], domains: new Set(pages.map((p) => p.domain)).size, pagesRequested: 0,
    pagesFetched: { exa: 0, direct: 0 }, pagesFailed: 0, pagesSkippedPast: 0, extractFailures: 0, events: 0, costDollars: 0,
  };
  if (!pages.length) throw new Error(`registry: no trusted domains with urls in ${file}`);

  const before = pages.length;
  pages = pages.filter((p) => !isPastDatedUrl(p.url, from));
  stats.pagesSkippedPast = before - pages.length;
  if (Number.isFinite(limits.maxPages)) {
    // Spread a capped run across domains (round-robin) so a small test still touches several sites.
    const byDomain = new Map();
    for (const p of pages) { if (!byDomain.has(p.domain)) byDomain.set(p.domain, []); byDomain.get(p.domain).push(p); }
    const rr = []; const lists = [...byDomain.values()];
    for (let i = 0; rr.length < pages.length; i++) for (const l of lists) if (l[i]) rr.push(l[i]);
    pages = rr.slice(0, limits.maxPages);
  }
  stats.pagesRequested = pages.length;
  if (!pages.length) throw new Error(`registry: every trusted page is date-stamped before ${from} (${stats.pagesSkippedPast} skipped)`);

  const key = requireKey('EXA');
  const note = (m) => { if (stats.notes.length < 40) stats.notes.push(m); };

  // 1. Exa contents, in batches.
  const batches = [];
  for (let i = 0; i < pages.length; i += EXA_BATCH) batches.push(pages.slice(i, i + EXA_BATCH));
  const texts = new Map(); // url -> { title, text, method }
  await mapLimit(batches, REGISTRY.fetchConcurrency, async (batch) => {
    stats.requests++;
    try {
      const { got, cost, statuses } = await exaContents(batch.map((p) => p.url), key);
      stats.costDollars += cost;
      for (const p of batch) {
        const g = got.get(normUrl(p.url));
        if (g && g.text.length >= MIN_TEXT) { texts.set(p.url, { title: g.title, text: g.text, method: 'exa' }); continue; }
        const st = statuses.find((s) => normUrl(s.id) === normUrl(p.url));
        note(`exa gave no usable text for ${p.url}${st?.error ? ` (${st.error.tag || ''} ${st.error.httpStatusCode || ''})` : ''}`);
      }
    } catch (err) {
      note(`exa contents call failed for ${batch.length} urls (${batch[0].url} ...): ${String(err.message).slice(0, 200)}`);
    }
  });

  // 2. Direct fetch for what Exa could not give.
  const missing = pages.filter((p) => !texts.has(p.url));
  await mapLimit(missing, REGISTRY.fetchConcurrency, async (p) => {
    stats.requests++;
    try {
      const { title, text } = htmlToText(await fetchText(p.url, { timeoutMs: 45000, retries: 1 }));
      if (text.length < MIN_TEXT) throw new Error(`only ${text.length} chars of text`);
      texts.set(p.url, { title, text, method: 'direct' });
    } catch (err) {
      stats.pagesFailed++;
      note(`FAILED ${p.url}: ${String(err.message).slice(0, 160)}`);
    }
  });
  for (const t of texts.values()) stats.pagesFetched[t.method]++;
  if (texts.size === 0) throw new Error(`registry: every one of ${pages.length} pages failed to fetch; first: ${stats.notes[0] || 'unknown'}`);

  // 3. Extract.
  const snap = { ...extractStats };
  const events = [];
  const fetched = pages.filter((p) => texts.has(p.url));
  await mapLimit(fetched, EXTRACT.concurrency, async (p) => {
    const t = texts.get(p.url);
    try {
      const ex = await extractPage({ url: p.url, title: t.title, text: t.text, from, to, ctx });
      events.push(...expand(ex, { source: name, sourceUrl: p.url }));
    } catch (err) {
      stats.extractFailures++;
      note(`extract failed ${p.url}: ${String(err.message).slice(0, 160)}`);
    }
  });
  if (stats.extractFailures === fetched.length) throw new Error(`registry: extraction failed on all ${fetched.length} fetched pages; first: ${stats.notes.find((n) => n.startsWith('extract failed')) || 'unknown'}`);
  stats.events = events.length;
  stats.costDollars = Math.round(stats.costDollars * 10000) / 10000;
  stats.extract = Object.fromEntries(Object.keys(extractStats).map((k) => [k, extractStats[k] - snap[k]]));
  return { events, stats };
}
