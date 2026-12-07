/**
 * discovery/normalize/store.js
 * The event store: events are remembered between runs so a listing that one night's search misses does not
 * vanish, and so there is a record of what was held back.
 *
 * File (config.STORE.file): /Users/arjundivecha/Dropbox/AAA Backup/A Working/Curate-My-World Squirtle/data/discovery-event-store.json
 *   { updatedAt, events: { "<id>": { firstSeen, lastSeen, status: 'shown'|'held', reason: null|string, event: AppEvent } } }
 * firstSeen/lastSeen are ISO timestamps. A missing file is an empty store; an unreadable one THROWS (never
 * overwritten). Writes are atomic. The caller (run.js) must not call saveStore for a partial or dry run.
 *
 * upsertStore(store, shown, heldBack, {now}) -> new store: every shown and held-back event is upserted by id,
 *   firstSeen kept from the earlier record, lastSeen = now, the event replaced by the newer record; records whose
 *   date is more than 7 days before today (Pacific) are pruned.
 * publishable(store, {from, to, now}) -> shown events with from <= date <= to and lastSeen within
 *   config.STORE.keepSeenWithinDays days of now.
 */
import fs from 'fs';
import { STORE } from '../config.js';
import { pacificDate } from '../lib/event.js';
import { writeJsonAtomic } from './fsutil.js';

export const PRUNE_AFTER_DAYS = 7;
const DAY_MS = 86400000;

export function loadStore(file) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf-8'); } catch (e) {
    if (e.code === 'ENOENT') return { updatedAt: null, events: {} };
    throw new Error(`event store ${file} is unreadable (${e.message}); refusing to overwrite it`);
  }
  let j;
  try { j = JSON.parse(raw); } catch (e) { throw new Error(`event store ${file} is not valid JSON (${e.message}); refusing to overwrite it`); }
  if (!j || typeof j.events !== 'object' || Array.isArray(j.events)) throw new Error(`event store ${file} has no "events" object; refusing to overwrite it`);
  return j;
}

export function saveStore(file, store) { writeJsonAtomic(file, { updatedAt: store.updatedAt, events: store.events }, 0); }

export function upsertStore(store, shown, heldBack, { now = new Date() } = {}) {
  const nowIso = new Date(now).toISOString();
  const events = { ...(store?.events || {}) };
  const put = (ev, status) => {
    const { reason = null, ...event } = ev;
    const old = events[ev.id];
    events[ev.id] = { firstSeen: old?.firstSeen || nowIso, lastSeen: nowIso, status, reason: status === 'held' ? reason : null, event };
  };
  for (const ev of shown) put(ev, 'shown');
  for (const ev of heldBack) put(ev, 'held');
  const cutoff = pacificDate(-PRUNE_AFTER_DAYS, new Date(now));
  let pruned = 0;
  for (const [id, rec] of Object.entries(events)) {
    const d = String(rec.event?.startDate || '').slice(0, 10);
    if (d && d < cutoff) { delete events[id]; pruned++; }
  }
  return { updatedAt: nowIso, events, pruned };
}

export function publishable(store, { from, to, now = new Date() }) {
  const nowMs = new Date(now).getTime();
  const maxAge = STORE.keepSeenWithinDays * DAY_MS;
  const out = [];
  for (const rec of Object.values(store?.events || {})) {
    if (rec.status !== 'shown') continue;
    const d = String(rec.event?.startDate || '').slice(0, 10);
    if (d < from || d > to) continue;
    if (nowMs - new Date(rec.lastSeen).getTime() > maxAge) continue;
    out.push(rec.event);
  }
  return out;
}
