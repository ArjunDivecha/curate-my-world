/**
 * discovery/run.js
 * Orchestrator CLI for the Bay Area event-discovery pipeline (phase 1, standalone; touches no server code).
 *
 *   node discovery/run.js [--sources a,b,c] [--days N] [--no-llm] [--max-searches N] [--force-sweep]
 *                         [--dry-run] [--force-replace] [--replay <run dir>] [--registry <file>]
 *
 * Flow: load each source adapter (discovery/sources/<name>.js; a missing file is recorded as "adapter not
 * found") and run them concurrently, each in try/catch -> raw/<source>.json as soon as it finishes ->
 * window filter -> Bay Area filter -> classify (category + routine flag) -> drop "other" -> dedupe (with
 * provenance) -> AppEvents -> trust gate (normalize/trust.js) -> event store upsert (normalize/store.js) ->
 * publishable events (store's shown events in the window seen recently) -> output.
 * Window = today (Pacific) through today + (days - 1), inclusive, i.e. `days` calendar days.
 *
 * --replay <run dir>: skip fetching; candidates come from <run dir>/raw/<source>.json. A replay never writes the
 *   store or the latest-result file unless --force-replace is also given.
 * --registry <file>: test parameter, read the source registry from this file instead of
 *   <repo>/data/discovery-source-registry.json. A missing registry file aborts the run before any fetching.
 *
 * Inputs : adapters in /Users/arjundivecha/Dropbox/AAA Backup/A Working/Curate-My-World Squirtle/curate-events-api/discovery/sources/
 *          API keys via discovery/lib/env.js; category cache <repo>/data/discovery-cache/categories.json
 *          source registry <repo>/data/discovery-source-registry.json; event store <repo>/data/discovery-event-store.json
 * Outputs: run directory <repo>/logs/discovery_run_<YYYYMMDD_HHMMSS>/ with run.log, progress.json (heartbeat),
 *          raw/<source>.json, events.json (publishable events), held_back.json (AppEvents plus `reason`),
 *          registry_candidates.json (unlisted domains with >= 10 events), report.json, report.md
 *          Latest result (atomic replace): <repo>/data/discovery-events-cache.json
 *          Event store (atomic replace, same conditions as the latest result): <repo>/data/discovery-event-store.json
 *          where <repo> = /Users/arjundivecha/Dropbox/AAA Backup/A Working/Curate-My-World Squirtle
 * Latest file and store are NOT written when: --dry-run; --replay without --force-replace; more than half of the requested sources failed; the run did
 * not use the full default source list (a partial run must not wipe a good one) unless --force-replace.
 * Exit code 0 = at least one source succeeded and there are events; 1 otherwise.
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import * as config from './config.js';
import { loadKeys } from './lib/env.js';
import { pacificDate, inWindow } from './lib/event.js';
import { inBayArea } from './normalize/bayArea.js';
import { classify } from './normalize/classify.js';
import { dedupe } from './normalize/dedupe.js';
import { toAppEvents } from './normalize/output.js';
import { loadRegistry, applyTrust, trustOf } from './normalize/trust.js';
import { loadStore, saveStore, upsertStore, publishable } from './normalize/store.js';
import { domainOf } from './lib/domain.js';
import { writeJsonAtomic, writeFileAtomic } from './normalize/fsutil.js';
import * as llm from './extract/llm.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '../..');
const LATEST = path.join(REPO, 'data', 'discovery-events-cache.json');
const CACHE_DIR = path.join(REPO, 'data', 'discovery-cache');
const STORE_FILE = path.join(REPO, config.STORE.file);
const LOCAL_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00$/;

function parseArgs(argv) {
  const o = { sources: null, days: config.WINDOW_DAYS, noLlm: false, maxSearches: undefined, forceSweep: false, dryRun: false, forceReplace: false, replay: null, registry: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = () => { if (i + 1 >= argv.length) throw new Error(`${a} needs a value`); return argv[++i]; };
    if (a === '--sources') o.sources = val().split(',').map((s) => s.trim()).filter(Boolean);
    else if (a === '--days') o.days = Number(val());
    else if (a === '--no-llm') o.noLlm = true;
    else if (a === '--max-searches') o.maxSearches = Number(val());
    else if (a === '--force-sweep') o.forceSweep = true;
    else if (a === '--dry-run') o.dryRun = true;
    else if (a === '--force-replace') o.forceReplace = true;
    else if (a === '--replay') o.replay = path.resolve(val());
    else if (a === '--registry') o.registry = path.resolve(val());
    else throw new Error(`unknown flag ${a}`);
  }
  if (!Number.isInteger(o.days) || o.days < 1 || o.days > 120) throw new Error('--days must be an integer from 1 to 120');
  if (o.maxSearches !== undefined && !Number.isFinite(o.maxSearches)) throw new Error('--max-searches must be a number');
  return o;
}

const stamp = () => { const d = new Date(); const p = (n) => String(n).padStart(2, '0'); return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`; };

async function loadAdapter(name) {
  const file = path.join(HERE, 'sources', `${name}.js`);
  if (!fs.existsSync(file)) return { error: 'adapter not found' };
  try {
    const mod = await import(pathToFileURL(file).href);
    if (typeof mod.fetchEvents !== 'function') return { error: 'adapter has no fetchEvents export' };
    return { mod };
  } catch (e) { return { error: `adapter failed to load: ${e.message}` }; }
}

const countBy = (arr, f) => arr.reduce((m, x) => { const k = f(x); m[k] = (m[k] || 0) + 1; return m; }, {});

export async function main(argv = process.argv.slice(2)) {
  const t0 = Date.now();
  const opts = parseArgs(argv);
  const requested = opts.sources || [...config.SOURCES];
  const unknown = requested.filter((s) => !config.SOURCES.includes(s));
  if (unknown.length) throw new Error(`unknown source(s): ${unknown.join(', ')}`);
  const fullRun = config.SOURCES.every((s) => requested.includes(s));

  const runDir = path.join(REPO, 'logs', `discovery_run_${stamp()}`);
  fs.mkdirSync(path.join(runDir, 'raw'), { recursive: true });
  const logFile = path.join(runDir, 'run.log');
  const log = (m) => { const line = `${new Date().toISOString()} ${typeof m === 'string' ? m : JSON.stringify(m)}`; console.log(line); fs.appendFileSync(logFile, `${line}\n`); };
  const progress = { stage: 'starting', sourcesDone: 0, sourcesTotal: requested.length, updated: null };
  const beat = (stage) => { if (stage) progress.stage = stage; progress.updated = new Date().toISOString(); writeJsonAtomic(path.join(runDir, 'progress.json'), progress); };
  beat();

  // Fail before spending anything when the registry is missing: never default to trusting everything.
  const registry = loadRegistry(REPO, opts.registry);
  const registryFile = opts.registry || path.join(REPO, config.REGISTRY.file);
  if (opts.replay && !fs.existsSync(path.join(opts.replay, 'raw'))) throw new Error(`--replay: no raw/ directory in ${opts.replay}`);

  const from = pacificDate(0), to = pacificDate(opts.days - 1);
  log(`discovery run: sources=${requested.join(',')} window ${from}..${to} noLlm=${opts.noLlm} dryRun=${opts.dryRun}${opts.replay ? ` replay=${opts.replay}` : ''}`);
  log(`run directory: ${runDir}`);
  const ctx = { keys: loadKeys(), log, cacheDir: CACHE_DIR, config, noLlm: opts.noLlm, llm, forceSweep: opts.forceSweep, limits: { maxSearches: opts.maxSearches }, runDir };
  fs.mkdirSync(CACHE_DIR, { recursive: true });

  // ---- 1. sources, concurrently ----
  beat('fetching sources');
  const timer = setInterval(() => beat(), 15000);
  const perSource = {};
  await Promise.all(requested.map(async (name) => {
    const rec = { name, error: null, stats: null, raw: [] };
    perSource[name] = rec;
    const t = Date.now();
    if (opts.replay) {
      const f = path.join(opts.replay, 'raw', `${name}.json`);
      try {
        const j = JSON.parse(fs.readFileSync(f, 'utf-8'));
        if (!Array.isArray(j.events)) throw new Error('no events array');
        rec.raw = j.events; rec.stats = j.stats || null; rec.error = j.error || null;
      } catch (e) { rec.error = e.code === 'ENOENT' ? `no raw file in replay (${f})` : `replay file unreadable: ${e.message}`; }
      rec.seconds = 0;
      progress.sourcesDone++;
      log(`source ${name}: ${rec.error ? `FAILED (${rec.error})` : `${rec.raw.length} candidates (replayed)`}`);
      return;
    }
    const { mod, error } = await loadAdapter(name);
    if (error) rec.error = error;
    else {
      try {
        const res = await mod.fetchEvents({ from, to, ctx });
        if (!res || !Array.isArray(res.events)) throw new Error('adapter returned no events array');
        rec.raw = res.events; rec.stats = res.stats || null;
      } catch (e) { rec.error = String(e?.message || e); }
    }
    rec.seconds = Math.round((Date.now() - t) / 100) / 10;
    writeJsonAtomic(path.join(runDir, 'raw', `${name}.json`), { source: name, from, to, fetchedAt: new Date().toISOString(), error: rec.error, stats: rec.stats, events: rec.raw }, 0);
    progress.sourcesDone++;
    log(`source ${name}: ${rec.error ? `FAILED (${rec.error})` : `${rec.raw.length} candidates`} in ${rec.seconds}s`);
    beat();
  }));
  clearInterval(timer);

  // ---- 2. window -> Bay Area -> classify -> other -> dedupe ----
  beat('normalising');
  const drops = { invalid: 0, outOfWindow: 0, notBayArea: 0, other: 0, merged: 0 };
  const per = Object.fromEntries(requested.map((n) => [n, { candidates: perSource[n].raw.length, inWindow: 0, inBayArea: 0, notOther: 0, contributed: 0, onlyIt: 0, shownContributed: 0, shownOnlyIt: 0 }]));
  const pool = [];
  for (const name of requested) {
    for (const ev of perSource[name].raw) {
      if (!ev || typeof ev.title !== 'string' || !ev.title.trim() || typeof ev.startLocal !== 'string' || !LOCAL_RE.test(ev.startLocal)) { drops.invalid++; continue; }
      const e = { ...ev, source: ev.source || name };
      if (!inWindow(e, from, to)) { drops.outOfWindow++; continue; }
      per[name].inWindow++;
      const geo = inBayArea(e);
      if (!geo.ok) { drops.notBayArea++; continue; }
      per[name].inBayArea++;
      pool.push({ ...e, city: geo.city, county: geo.county });
    }
  }
  log(`after window and Bay Area filters: ${pool.length} events`);

  beat('classifying');
  const cls = await classify(pool, ctx);
  const kept = [];
  for (const ev of cls.events) {
    if (ev.category === 'other') { drops.other++; continue; }
    per[ev.source] && per[ev.source].notOther++;
    kept.push(ev);
  }
  beat('deduping');
  const merged = dedupe(kept);
  drops.merged = kept.length - merged.length;
  for (const ev of merged) {
    for (const s of ev._foundBy) if (per[s]) per[s].contributed++;
    if (ev._foundBy.length === 1 && per[ev._foundBy[0]]) per[ev._foundBy[0]].onlyIt++;
  }
  const appEvents = toAppEvents(merged).sort((a, b) => a.startDate.localeCompare(b.startDate) || a.title.localeCompare(b.title));
  log(`merged: ${appEvents.length} events (${kept.length} before merge)`);

  // ---- 2b. trust gate -> store -> publishable ----
  beat('trust');
  const { shown, heldBack, dropped } = applyTrust(appEvents, registry);
  const heldByReason = countBy(heldBack, (e) => e.reason);
  if (dropped.length) heldByReason.multiplex = dropped.length;
  const shownByTrust = countBy(shown, (e) => e._trust);
  const shownByCategory = countBy(shown, (e) => e.category);
  for (const ev of shown) {
    for (const s of ev._foundBy) if (per[s]) per[s].shownContributed++;
    if (ev._foundBy.length === 1 && per[ev._foundBy[0]]) per[ev._foundBy[0]].shownOnlyIt++;
  }
  log(`trust gate: ${shown.length} shown, ${heldBack.length} held back (${JSON.stringify(heldByReason)})`);

  const failed = requested.filter((n) => perSource[n].error);
  const succeeded = requested.filter((n) => !perSource[n].error);
  const majorityFailed = failed.length * 2 > requested.length;
  const store0 = loadStore(STORE_FILE);
  const now = new Date();
  const store1 = upsertStore(store0, shown, heldBack, { now });
  const events = publishable(store1, { from, to, now }).sort((a, b) => a.startDate.localeCompare(b.startDate) || a.title.localeCompare(b.title));
  const fromThisRun = new Set(shown.map((e) => e.id));
  const fromStoreOnly = events.filter((e) => !fromThisRun.has(e.id)).length;
  log(`published: ${events.length} events (${fromStoreOnly} remembered from earlier runs, store pruned ${store1.pruned})`);

  // domain statistics for the report and the registry-candidates file
  const heldIds = new Set(heldBack.map((e) => e.id)), shownIds = fromThisRun;
  const dom = new Map();
  for (const ev of appEvents) {
    for (const d of ev._domains) {
      if (!dom.has(d)) dom.set(d, { domain: d, eventsRead: 0, shown: 0, heldBack: 0, corroboratedByTrusted: 0, pages: new Set() });
      const r = dom.get(d);
      r.eventsRead++;
      if (shownIds.has(ev.id)) r.shown++; else if (heldIds.has(ev.id)) r.heldBack++;
      const trustedSource = ev._foundBy.some((s) => config.TRUSTED_SOURCES.includes(s));
      if (trustedSource || ev._domains.some((x) => x !== d && trustOf(registry, x) === 'trusted')) r.corroboratedByTrusted++;
      for (const u of ev._pages) if (domainOf(u) === d && r.pages.size < 5) r.pages.add(u);
    }
  }
  const topDomains = [...dom.values()].sort((a, b) => b.eventsRead - a.eventsRead || a.domain.localeCompare(b.domain)).slice(0, 40)
    .map((r) => ({ domain: r.domain, registryTrust: trustOf(registry, r.domain), inRegistry: Boolean(registry.domains[r.domain]), eventsRead: r.eventsRead, shown: r.shown, heldBack: r.heldBack }));
  const registryCandidates = [...dom.values()].filter((r) => !registry.domains[r.domain] && r.eventsRead >= 10)
    .sort((a, b) => b.eventsRead - a.eventsRead)
    .map((r) => ({ domain: r.domain, events: r.eventsRead, corroborated: r.corroboratedByTrusted, corroboratedShare: Math.round((1000 * r.corroboratedByTrusted) / r.eventsRead) / 1000, shown: r.shown, heldBack: r.heldBack, pages: [...r.pages] }));

  // ---- 3. report ----
  const exitOk = succeeded.length > 0 && events.length > 0;
  const replayBlocked = Boolean(opts.replay) && !opts.forceReplace;
  const replace = !opts.dryRun && !replayBlocked && !majorityFailed && exitOk && (fullRun || opts.forceReplace);
  const byCategory = countBy(events, (e) => e.category);
  const timeKnown = events.filter((e) => e._timeKnown).length;
  const report = {
    generatedAt: new Date().toISOString(), runDir, window: { from, to }, days: opts.days, flags: { ...opts, sources: requested },
    warning: majorityFailed ? `MORE THAN HALF OF THE SOURCES FAILED (${failed.length} of ${requested.length}); latest-result file was NOT replaced` : null,
    latestReplaced: replace,
    latestNotReplacedBecause: replace ? null : [opts.dryRun && 'dry run', majorityFailed && 'more than half the sources failed', !exitOk && 'no usable events or no source succeeded', !fullRun && !opts.forceReplace && 'run did not use the full source list (use --force-replace)', replayBlocked && 'replay without --force-replace'].filter(Boolean),
    sources: Object.fromEntries(requested.map((n) => [n, { ...per[n], error: perSource[n].error, seconds: perSource[n].seconds, stats: perSource[n].stats }])),
    trust: { merged: appEvents.length, shown: shown.length, heldBack: heldBack.length, multiplexDropped: dropped.length, heldBackByReason: heldByReason, shownByTrust, shownByCategory,
      published: events.length, publishedFromStoreOnly: fromStoreOnly, storePruned: store1.pruned, storeRecords: Object.keys(store1.events).length, registryFile, registryUpdatedAt: registry.updatedAt || null, topDomains,
      registryCandidateDomains: registryCandidates.length },
    totals: { finalEvents: events.length, byCategory, timeKnown, timeKnownShare: events.length ? Math.round((1000 * timeKnown) / events.length) / 1000 : 0 },
    drops, classify: cls.stats, llmUsage: { ...llm.usage }, elapsedSeconds: Math.round((Date.now() - t0) / 100) / 10,
  };
  writeJsonAtomic(path.join(runDir, 'events.json'), events, 0);
  writeJsonAtomic(path.join(runDir, 'held_back.json'), heldBack, 0);
  writeJsonAtomic(path.join(runDir, 'registry_candidates.json'), { generatedAt: report.generatedAt, minEvents: 10, domains: registryCandidates });
  writeJsonAtomic(path.join(runDir, 'report.json'), report);
  writeFileAtomic(path.join(runDir, 'report.md'), renderMd(report));

  if (replace) {
    writeJsonAtomic(LATEST, {
      generatedAt: report.generatedAt, window: { from, to }, events,
      sources: Object.fromEntries(requested.map((n) => [n, { candidates: per[n].candidates, valid: per[n].notOther, unique: per[n].onlyIt, error: perSource[n].error }])),
    }, 0);
    log(`latest result replaced: ${LATEST}`);
    saveStore(STORE_FILE, store1);
    log(`event store written: ${STORE_FILE} (${Object.keys(store1.events).length} records)`);
  } else log(`latest result and event store NOT written (${report.latestNotReplacedBecause.join('; ')})`);
  beat('done');
  log(`done in ${report.elapsedSeconds}s; exit ${exitOk ? 0 : 1}`);
  return { exitCode: exitOk ? 0 : 1, report };
}

function renderMd(r) {
  const L = [];
  L.push('# Discovery run report', '');
  if (r.warning) L.push(`**WARNING: ${r.warning}**`, '');
  L.push(`Window ${r.window.from} to ${r.window.to} (Pacific), ${r.totals.finalEvents} published events, ${r.elapsedSeconds}s. Latest-result file ${r.latestReplaced ? 'replaced' : `not replaced (${r.latestNotReplacedBecause.join('; ')})`}.`, '');
  const t = r.trust;
  L.push('## Trust gate', '', `${t.merged} merged events: ${t.shown} shown this run, ${t.heldBack} held back, ${t.multiplexDropped} multiplex showtimes dropped. ${t.published} published after the store (${t.publishedFromStoreOnly} remembered from earlier runs; store holds ${t.storeRecords} records, pruned ${t.storePruned}). Registry: ${t.registryFile} (updated ${t.registryUpdatedAt || '—'}).`, '');
  L.push('Held back / dropped by reason:', '', ...Object.entries(t.heldBackByReason).map(([k, v]) => `- ${k}: ${v}`), '', 'Shown by trust kind:', '', ...Object.entries(t.shownByTrust).map(([k, v]) => `- ${k}: ${v}`), '', 'Shown by category:', '', ...Object.entries(t.shownByCategory).sort((a, b) => b[1] - a[1]).map(([k, v]) => `- ${k}: ${v}`), '');
  L.push('## Top 40 domains by events read', '', '| domain | registry trust | events read | shown | held back |', '|---|---|---|---|---|', ...t.topDomains.map((d) => `| ${d.domain} | ${d.registryTrust}${d.inRegistry ? '' : ' (unlisted)'} | ${d.eventsRead} | ${d.shown} | ${d.heldBack} |`), '', `${t.registryCandidateDomains} unlisted domains with 10 or more events are in registry_candidates.json.`, '');
  L.push('## Sources', '', '| source | candidates | in window | in Bay Area | not other | contributed | only this source | shown contributed | shown only this source | error |', '|---|---|---|---|---|---|---|---|---|---|');
  for (const [n, s] of Object.entries(r.sources)) L.push(`| ${n} | ${s.candidates} | ${s.inWindow} | ${s.inBayArea} | ${s.notOther} | ${s.contributed} | ${s.onlyIt} | ${s.shownContributed} | ${s.shownOnlyIt} | ${s.error || '—'} |`);
  L.push('', '### Source stats', '');
  for (const [n, s] of Object.entries(r.sources)) L.push(`- ${n}: \`${JSON.stringify(s.stats)}\``);
  L.push('', '## Dropped at each stage', '', ...Object.entries(r.drops).map(([k, v]) => `- ${k}: ${v}`));
  L.push('', '## Categories', '', ...Object.entries(r.totals.byCategory).sort((a, b) => b[1] - a[1]).map(([k, v]) => `- ${k}: ${v}`));
  L.push('', `Known start time: ${r.totals.timeKnown} of ${r.totals.finalEvents} (${(r.totals.timeKnownShare * 100).toFixed(1)}%).`);
  L.push('', '## Classification', '', `\`${JSON.stringify(r.classify)}\``, '', '## Model usage', '', `\`${JSON.stringify(r.llmUsage)}\``, '');
  return L.join('\n');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then(({ exitCode }) => process.exit(exitCode)).catch((e) => { console.error(`FATAL: ${e.stack || e.message}`); process.exit(1); });
}
