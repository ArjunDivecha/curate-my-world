/**
 * discovery/normalize/classify.js
 * Assigns each event one of the 12 app categories in config.CATEGORIES, or 'other'.
 *
 * Step 1, deterministic rules from `categoryHint` by source (Ticketmaster segment/genre, DoTheBay category
 * strings, hints starting "music:"). Step 2, everything still undecided goes to the model in batches of 50
 * (discovery/extract/llm.js chatJson; no model ID here). Model answers are cached per normalised
 * "title|venue" so a repeat run costs nothing.
 *
 * Inputs : events (CandidateEvents); ctx = { cacheDir, noLlm, log }.
 * Files  : reads and atomically rewrites (after every batch)
 *          <ctx.cacheDir>/categories.json   (normally /Users/arjundivecha/Dropbox/AAA Backup/A Working/Curate-My-World Squirtle/data/discovery-cache/categories.json)
 * Returns: { events: [event + category], stats } where stats =
 *          { byRule, byCache, byModel, noLlmSkipped, failedBatches, failedEvents, invalidAnswers, batches }.
 * Fail is fail: events whose batch failed (or whose answer was not a valid category) stay 'other' and are counted.
 * With ctx.noLlm the model step is skipped and undecided events stay 'other'.
 */
import fs from 'fs';
import path from 'path';
import { CATEGORIES } from '../config.js';
import { norm } from '../lib/text.js';
import { mapLimit } from '../lib/http.js';
import { chatJson } from '../extract/llm.js';
import { writeJsonAtomic } from './fsutil.js';

export const APP_CATEGORIES = Object.keys(CATEGORIES);
const VALID = new Set([...APP_CATEGORIES, 'other']);
const UNDECIDED = null;
const BATCH = 50;

const DOTHEBAY = {
  'music': 'music', 'dj/parties': 'music', 'djs/parties': 'music', 'dj': 'music', 'parties': 'music',
  'theatre & performing arts': 'theatre', 'theater & performing arts': 'theatre', 'theatre': 'theatre', 'theater': 'theatre',
  'comedy': 'comedy', 'film': 'movies', 'food & drink': 'food', 'arts & family': 'art', 'the arts': 'art',
  'lecture/education': 'lectures', 'literature': 'lectures', 'lgbtq': 'lgbtq', 'drag': 'lgbtq', 'dance': 'dance',
  'sports': 'other', 'shopping': 'other', 'outdoor & recreation': 'other', 'activism': 'other',
  'variety': UNDECIDED, 'holiday event': UNDECIDED, 'experiences': UNDECIDED, 'festival': UNDECIDED,
};

/** Ticketmaster "Segment / Genre / SubGenre" -> category, or null when undecided. */
function ticketmasterRule(hint) {
  const [segment = '', genre = '', sub = ''] = hint.split(' / ').map((x) => x.trim().toLowerCase());
  const g = genre, s = sub;
  if (segment === 'music') return 'music';
  if (segment === 'film') return 'movies';
  if (segment === 'sports') return 'other';
  if (segment === 'arts & theatre') {
    if (s === 'drag') return 'lgbtq';
    if (g === 'comedy' || s === 'comedy' || s === 'stand-up') return 'comedy';
    if (g === 'dance') return 'dance';
    if (g === 'classical') return 'music';
    if (g === 'opera' || g === 'theatre' || g === 'theater' || g === 'magic & illusion' || g === 'circus & specialty acts' || g === 'puppetry'
      || g === 'performance art' || s.includes('musical') || s.includes('play')) return 'theatre';
    if (g === "children's theatre" || g === 'children' || g === 'family') return 'kids';
    if (g === 'fine art' || g === 'visual arts') return 'art';
    if (g === 'lecture' || g === 'seminar' || g === 'spoken word') return 'lectures';
    return UNDECIDED;
  }
  if (segment === 'miscellaneous') {
    if (g === 'family' || g === 'children') return 'kids';
    if (g === 'lecture/seminar' || g === 'lecture' || g === 'seminar') return 'lectures';
    if (g === 'comedy') return 'comedy';
    if (g === 'food & drink') return 'food';
    if (g === 'religious' || g === 'upsell') return 'other';
    return UNDECIDED;
  }
  return UNDECIDED;
}

/** The deterministic step. Returns a category, 'other', or null (undecided -> ask the model). */
export function ruleCategory(ev) {
  const hint = String(ev.categoryHint || '').trim();
  if (!hint) return UNDECIDED;
  const lower = hint.toLowerCase();
  if (lower.startsWith('music:')) return 'music';
  if (ev.source === 'ticketmaster') return ticketmasterRule(hint);
  if (ev.source === 'dothebay') {
    for (const part of lower.split(/[,|;]/).map((x) => x.trim()).filter(Boolean)) {
      if (part in DOTHEBAY) { if (DOTHEBAY[part] !== UNDECIDED) return DOTHEBAY[part]; continue; }
    }
    return UNDECIDED;
  }
  if (APP_CATEGORIES.includes(lower)) return lower;
  return UNDECIDED;
}

export const cacheKey = (ev) => `${norm(ev.title)}|${norm(ev.venue)}`;

const DEFINITIONS = `Categories:
music = concerts, club shows, DJ nights
theatre = plays, musicals, opera, circus
comedy = stand-up and improv
movies = film screenings
art = visual art, galleries, museums, craft markets
food = food and drink
tech = tech, startup, AI
lectures = talks, author readings, classes for adults
kids = aimed at children or families
desi = South Asian cultural
dance = dance performance or social dance
lgbtq = explicitly queer events and drag
other = sports, religious services, anything else`;

const SYSTEM = `You classify Bay Area events into exactly one category each. ${DEFINITIONS}
You will get lines "id: title @ venue, city (hint)". Merchandise, parking passes, VIP or add-on packages and gift items are never events: answer other. A named musician or band at a music venue is music. Reply with a single JSON object mapping every id to one category name from the list above, nothing else.`;

function loadCache(file) {
  try { const j = JSON.parse(fs.readFileSync(file, 'utf-8')); return j && typeof j === 'object' ? j : {}; } catch (e) {
    if (e.code === 'ENOENT') return {};
    throw new Error(`category cache ${file} is unreadable (${e.message}); refusing to overwrite it`);
  }
}

export async function classify(events, ctx = {}) {
  const stats = { byRule: 0, byCache: 0, byModel: 0, noLlmSkipped: 0, failedBatches: 0, failedEvents: 0, invalidAnswers: 0, batches: 0 };
  const log = ctx.log || (() => {});
  const out = events.map((ev) => ({ ...ev }));
  const pending = [];   // indices needing the model

  const cacheFile = ctx.cacheDir ? path.join(ctx.cacheDir, 'categories.json') : null;
  const cache = cacheFile ? loadCache(cacheFile) : {};

  out.forEach((ev, i) => {
    const r = ruleCategory(ev);
    if (r !== UNDECIDED) { ev.category = r; stats.byRule++; return; }
    const hit = cache[cacheKey(ev)];
    if (hit && VALID.has(hit)) { ev.category = hit; stats.byCache++; return; }
    pending.push(i);
  });

  if (ctx.noLlm) {
    for (const i of pending) out[i].category = 'other';
    stats.noLlmSkipped = pending.length;
    return { events: out, stats };
  }

  // One model question per distinct title|venue.
  const groups = new Map();
  for (const i of pending) { const k = cacheKey(out[i]); if (!groups.has(k)) groups.set(k, []); groups.get(k).push(i); }
  const keys = [...groups.keys()];
  const batches = [];
  for (let n = 0; n < keys.length; n += BATCH) batches.push(keys.slice(n, n + BATCH));
  stats.batches = batches.length;
  log(`[classify] ${pending.length} events (${keys.length} distinct title|venue) need the model, ${batches.length} batches`);

  await mapLimit(batches, 3, async (batch, bi) => {
    const lines = batch.map((k, n) => {
      const ev = out[groups.get(k)[0]];
      return `${n + 1}: ${ev.title.slice(0, 160)} @ ${ev.venue || 'unknown venue'}, ${ev.city || 'unknown city'}${ev.categoryHint ? ` (${ev.categoryHint.slice(0, 80)})` : ''}`;
    });
    let answers;
    try { answers = await chatJson({ system: SYSTEM, user: lines.join('\n'), maxTokens: 4000 }); } catch (err) {
      stats.failedBatches++;
      log(`[classify] batch ${bi + 1}/${batches.length} FAILED: ${err.message}`);
      for (const k of batch) for (const i of groups.get(k)) { out[i].category = 'other'; stats.failedEvents++; }
      return;
    }
    batch.forEach((k, n) => {
      const a = String(answers?.[String(n + 1)] ?? '').trim().toLowerCase();
      if (!VALID.has(a)) {
        stats.invalidAnswers += groups.get(k).length;
        for (const i of groups.get(k)) { out[i].category = 'other'; stats.failedEvents++; }
        return;
      }
      cache[k] = a;
      for (const i of groups.get(k)) { out[i].category = a; stats.byModel++; }
    });
    if (cacheFile) writeJsonAtomic(cacheFile, cache, 0);
    log(`[classify] batch ${bi + 1}/${batches.length} done`);
  });

  return { events: out, stats };
}
