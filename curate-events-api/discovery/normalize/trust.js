/**
 * discovery/normalize/trust.js
 * The trust gate: decides which merged events are published and which are held back.
 * Spec: "Trust, routine listings and memory" in
 * /Users/arjundivecha/Dropbox/AAA Backup/A Working/Curate-My-World Squirtle/curate-events-api/discovery/README.md
 *
 * Input file : <repoRoot>/<config.REGISTRY.file>
 *              = /Users/arjundivecha/Dropbox/AAA Backup/A Working/Curate-My-World Squirtle/data/discovery-source-registry.json
 *              { updatedAt, domains: { "<domain>": { trust: 'trusted'|'standard'|'blocked', kind, urls, note } } }
 *              A missing or malformed file THROWS: never default to trusting everything.
 * Output file: none (pure functions).
 *
 * applyTrust(events, registry) takes AppEvents ({category, venue, routine, _foundBy, _domains, ...}) and
 * returns { shown, heldBack, dropped }. Order of rules:
 *   a. movie events at a multiplex venue (config.MULTIPLEX_VENUE) are dropped (reason 'multiplex'; returned in
 *      `dropped`, not in heldBack, and never stored);
 *   b. blocked domains are removed from _domains; no trusted source and no domains left because of that -> held
 *      back 'blocked_only';
 *   c. shown if a _foundBy source is in config.TRUSTED_SOURCES (_trust 'source'), else a remaining domain is
 *      'trusted' ('trusted_domain'), else remaining distinct domains >= config.REGISTRY.minIndependentDomains
 *      ('corroborated'); otherwise held back 'uncorroborated';
 *   d. shown events flagged routine are held back 'routine' unless their category is in config.ROUTINE.showInCategories.
 * Domains missing from the registry count as 'standard'. Inputs are never mutated.
 */
import fs from 'fs';
import path from 'path';
import * as config from '../config.js';

const LEVELS = new Set(['trusted', 'standard', 'blocked']);

/** @param {string} repoRoot @param {string} [fileOverride] absolute path, for tests and --registry only */
export function loadRegistry(repoRoot, fileOverride) {
  const file = fileOverride || path.join(repoRoot, config.REGISTRY.file);
  let raw;
  try { raw = fs.readFileSync(file, 'utf-8'); } catch (e) { throw new Error(`source registry not readable at ${file}: ${e.message}`); }
  let reg;
  try { reg = JSON.parse(raw); } catch (e) { throw new Error(`source registry ${file} is not valid JSON: ${e.message}`); }
  if (!reg || typeof reg !== 'object' || !reg.domains || typeof reg.domains !== 'object' || Array.isArray(reg.domains)) throw new Error(`source registry ${file} has no "domains" object`);
  for (const [d, v] of Object.entries(reg.domains)) {
    if (!v || !LEVELS.has(v.trust)) throw new Error(`source registry ${file}: domain ${d} has invalid trust ${JSON.stringify(v?.trust)}`);
  }
  return reg;
}

export const trustOf = (registry, domain) => registry?.domains?.[domain]?.trust || 'standard';

export function applyTrust(events, registry) {
  if (!registry || typeof registry !== 'object' || !registry.domains) throw new Error('applyTrust needs a registry (loadRegistry)');
  const trustedSources = new Set(config.TRUSTED_SOURCES);
  const showRoutine = new Set(config.ROUTINE.showInCategories);
  const shown = [], heldBack = [], dropped = [];
  for (const ev of events) {
    if (ev.category === 'movies' && ev.venue && config.MULTIPLEX_VENUE.test(ev.venue)) { dropped.push({ ...ev, reason: 'multiplex' }); continue; }
    const before = ev._domains || [];
    const domains = before.filter((d) => trustOf(registry, d) !== 'blocked');
    const fromTrustedSource = (ev._foundBy || []).some((s) => trustedSources.has(s));
    const out = { ...ev, _domains: domains };
    if (!fromTrustedSource && domains.length === 0 && before.length > 0) { heldBack.push({ ...out, reason: 'blocked_only' }); continue; }
    let kind = null;
    if (fromTrustedSource) kind = 'source';
    else if (domains.some((d) => trustOf(registry, d) === 'trusted')) kind = 'trusted_domain';
    else if (new Set(domains).size >= config.REGISTRY.minIndependentDomains) kind = 'corroborated';
    if (!kind) { heldBack.push({ ...out, reason: 'uncorroborated' }); continue; }
    out._trust = kind;
    if (out.routine && !showRoutine.has(out.category)) { heldBack.push({ ...out, reason: 'routine' }); continue; }
    shown.push(out);
  }
  return { shown, heldBack, dropped };
}
