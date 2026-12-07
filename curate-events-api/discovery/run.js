/**
 * discovery/run.js
 * Orchestrator CLI for the Bay Area event-discovery pipeline (phase 1, standalone; touches no server code).
 *
 *   node discovery/run.js [--sources a,b,c] [--days N] [--no-llm] [--max-searches N] [--force-sweep]
 *                         [--dry-run] [--force-replace]
 *
 * Flow: load each source adapter (discovery/sources/<name>.js; a missing file is recorded as "adapter not
 * found") and run them concurrently, each in try/catch -> raw/<source>.json as soon as it finishes ->
 * window filter -> Bay Area filter -> classify -> drop "other" -> dedupe -> AppEvent output.
 * Window = today (Pacific) through today + (days - 1), inclusive, i.e. `days` calendar days.
 *
 * Inputs : adapters in /Users/arjundivecha/Dropbox/AAA Backup/A Working/Curate-My-World Squirtle/curate-events-api/discovery/sources/
 *          API keys via discovery/lib/env.js; category cache <repo>/data/discovery-cache/categories.json
 * Outputs: run directory <repo>/logs/discovery_run_<YYYYMMDD_HHMMSS>/ with run.log, progress.json (heartbeat),
 *          raw/<source>.json, events.json, report.json, report.md
 *          Latest result (atomic replace): <repo>/data/discovery-events-cache.json
 *          where <repo> = /Users/arjundivecha/Dropbox/AAA Backup/A Working/Curate-My-World Squirtle
 * Latest file is NOT replaced when: --dry-run; more than half of the requested sources failed; the run did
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
import { writeJsonAtomic, writeFileAtomic } from './normalize/fsutil.js';
import * as llm from './extract/llm.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '../..');
const LATEST = path.join(REPO, 'data', 'discovery-events-cache.json');
const CACHE_DIR = path.join(REPO, 'data', 'discovery-cache');
const LOCAL_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00$/;

function parseArgs(argv) {
  const o = { sources: null, days: config.WINDOW_DAYS, noLlm: false, maxSearches: undefined, forceSweep: false, dryRun: false, forceReplace: false };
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

  const from = pacificDate(0), to = pacificDate(opts.days - 1);
  log(`discovery run: sources=${requested.join(',')} window ${from}..${to} noLlm=${opts.noLlm} dryRun=${opts.dryRun}`);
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
  const per = Object.fromEntries(requested.map((n) => [n, { candidates: perSource[n].raw.length, inWindow: 0, inBayArea: 0, notOther: 0, contributed: 0, onlyIt: 0 }]));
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
  const events = toAppEvents(merged).sort((a, b) => a.startDate.localeCompare(b.startDate) || a.title.localeCompare(b.title));
  log(`final: ${events.length} events (${kept.length} before merge)`);

  // ---- 3. report ----
  const failed = requested.filter((n) => perSource[n].error);
  const succeeded = requested.filter((n) => !perSource[n].error);
  const majorityFailed = failed.length * 2 > requested.length;
  const exitOk = succeeded.length > 0 && events.length > 0;
  const replace = !opts.dryRun && !majorityFailed && exitOk && (fullRun || opts.forceReplace);
  const byCategory = countBy(events, (e) => e.category);
  const timeKnown = events.filter((e) => e._timeKnown).length;
  const report = {
    generatedAt: new Date().toISOString(), runDir, window: { from, to }, days: opts.days, flags: { ...opts, sources: requested },
    warning: majorityFailed ? `MORE THAN HALF OF THE SOURCES FAILED (${failed.length} of ${requested.length}); latest-result file was NOT replaced` : null,
    latestReplaced: replace,
    latestNotReplacedBecause: replace ? null : [opts.dryRun && 'dry run', majorityFailed && 'more than half the sources failed', !exitOk && 'no usable events or no source succeeded', !fullRun && !opts.forceReplace && 'run did not use the full source list (use --force-replace)'].filter(Boolean),
    sources: Object.fromEntries(requested.map((n) => [n, { ...per[n], error: perSource[n].error, seconds: perSource[n].seconds, stats: perSource[n].stats }])),
    totals: { finalEvents: events.length, byCategory, timeKnown, timeKnownShare: events.length ? Math.round((1000 * timeKnown) / events.length) / 1000 : 0 },
    drops, classify: cls.stats, llmUsage: { ...llm.usage }, elapsedSeconds: Math.round((Date.now() - t0) / 100) / 10,
  };
  writeJsonAtomic(path.join(runDir, 'events.json'), events, 0);
  writeJsonAtomic(path.join(runDir, 'report.json'), report);
  writeFileAtomic(path.join(runDir, 'report.md'), renderMd(report));

  if (replace) {
    writeJsonAtomic(LATEST, {
      generatedAt: report.generatedAt, window: { from, to }, events,
      sources: Object.fromEntries(requested.map((n) => [n, { candidates: per[n].candidates, valid: per[n].notOther, unique: per[n].onlyIt, error: perSource[n].error }])),
    }, 0);
    log(`latest result replaced: ${LATEST}`);
  } else log(`latest result NOT replaced (${report.latestNotReplacedBecause.join('; ')})`);
  beat('done');
  log(`done in ${report.elapsedSeconds}s; exit ${exitOk ? 0 : 1}`);
  return { exitCode: exitOk ? 0 : 1, report };
}

function renderMd(r) {
  const L = [];
  L.push('# Discovery run report', '');
  if (r.warning) L.push(`**WARNING: ${r.warning}**`, '');
  L.push(`Window ${r.window.from} to ${r.window.to} (Pacific), ${r.totals.finalEvents} final events, ${r.elapsedSeconds}s. Latest-result file ${r.latestReplaced ? 'replaced' : `not replaced (${r.latestNotReplacedBecause.join('; ')})`}.`, '');
  L.push('## Sources', '', '| source | candidates | in window | in Bay Area | not other | contributed | only this source | error |', '|---|---|---|---|---|---|---|---|');
  for (const [n, s] of Object.entries(r.sources)) L.push(`| ${n} | ${s.candidates} | ${s.inWindow} | ${s.inBayArea} | ${s.notOther} | ${s.contributed} | ${s.onlyIt} | ${s.error || '—'} |`);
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
