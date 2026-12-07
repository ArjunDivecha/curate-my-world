/**
 * discovery/lib/env.js
 * Loads API keys for the discovery pipeline. No outputs.
 * Reads, first match wins:
 *   process.env (always on Railway)
 *   /Users/arjundivecha/Dropbox/AAA Backup/A Working/Curate-My-World Squirtle/curate-events-api/.env
 *   /Users/arjundivecha/Dropbox/AAA Backup/A Working/Curate-My-World Squirtle/.env
 *   /Users/arjundivecha/Dropbox/AAA Backup/.env.txt   (local fallback)
 * OPENROUTER_API_KEY is the exception: locally it comes only from the repo-root .env (the
 * project's own key, so spend stays tracked per project), matching scripts/scrape-venues.js.
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const API_DIR = path.resolve(__dirname, '../..');
const FILES = [path.join(API_DIR, '.env'), path.resolve(API_DIR, '../.env'), '/Users/arjundivecha/Dropbox/AAA Backup/.env.txt'];

function parse(file) {
  const out = {};
  let text;
  try { text = fs.readFileSync(file, 'utf-8'); } catch { return out; }
  for (const line of text.split('\n')) {
    const m = line.match(/^\s*(?:export\s+)?([A-Z0-9_]+)\s*=\s*(.+?)\s*$/);
    if (!m) continue;
    // drop trailing inline comments ("value #note"), then quotes
    out[m[1]] = m[2].replace(/\s+#.*$/, '').trim().replace(/^["']|["']$/g, '');
  }
  return out;
}

let cached;
export function loadKeys() {
  if (cached) return cached;
  const onRailway = Boolean(process.env.RAILWAY_ENVIRONMENT);
  const fromFiles = {};
  for (const f of FILES) for (const [k, v] of Object.entries(parse(f))) if (!(k in fromFiles)) fromFiles[k] = v;
  const get = (name) => (onRailway ? process.env[name] : (process.env[name] || fromFiles[name])) || null;
  const projectEnv = parse(path.resolve(API_DIR, '../.env'));
  cached = {
    TICKETMASTER: get('TICKETMASTER_CONSUMER_KEY'),
    EXA: get('EXA_API_KEY'),
    PARALLEL: get('PARALLEL_API_KEY'),
    SERPAPI: get('SERPAPI_API_KEY'),
    OPENROUTER: onRailway ? (process.env.OPENROUTER_API_KEY || null) : (projectEnv.OPENROUTER_API_KEY || null),
  };
  return cached;
}

export function requireKey(name) {
  const v = loadKeys()[name];
  if (!v) throw new Error(`missing API key: ${name}`);
  return v;
}
