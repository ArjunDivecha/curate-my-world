/**
 * =============================================================================
 * SCRIPT NAME: DiscoveryClient.js
 * =============================================================================
 *
 * DESCRIPTION:
 * Adds the discovery pipeline's published events (curate-events-api/discovery/run.js) to the
 * all-categories response while it is being precomputed. It reads a snapshot file only: no
 * network calls, so the "never live at request time" rule holds.
 *
 * Discovery events are already merged, trust-gated and categorised by the pipeline, so they
 * skip the older deduplicator and listing-URL validator. Here they are only:
 *   - limited to dates from today (Pacific) through the requested range,
 *   - dropped when the category already lists an event with the same date and a matching title,
 *   - passed through the site's event blacklist.
 * An event described as "Runs through YYYY-MM-DD." whose first date has passed is shown on
 * today's date while the run lasts.
 *
 * INPUT FILES:
 * - /Users/arjundivecha/Dropbox/AAA Backup/A Working/Curate-My-World Squirtle/data/discovery-events-snapshot.json
 *   (a copy of data/discovery-events-cache.json, committed so the deploy carries it)
 * OUTPUT FILES: none
 *
 * VERSION: 1.0
 * LAST UPDATED: 2026-12-07
 * AUTHOR: Claude Code
 * =============================================================================
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { tokens, sameTitle } from '../../discovery/lib/text.js';
import { pacificDate } from '../../discovery/lib/event.js';
import { createLogger } from '../utils/logger.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SNAPSHOT_PATH = path.resolve(__dirname, '../../../data/discovery-events-snapshot.json');
const logger = createLogger('DiscoveryClient');

export class DiscoveryClient {
  constructor(snapshotPath = SNAPSHOT_PATH) {
    this.snapshotPath = snapshotPath;
    this.mtimeMs = null;
    this.events = [];
  }

  /** Load the snapshot (re-read when the file changes). A missing file means no discovery events. */
  load() {
    if (!fs.existsSync(this.snapshotPath)) {
      this.events = [];
      return this.events;
    }
    const { mtimeMs } = fs.statSync(this.snapshotPath);
    if (mtimeMs !== this.mtimeMs) {
      // A corrupt snapshot throws: better a failed refresh that keeps the old cache than a silent drop.
      const parsed = JSON.parse(fs.readFileSync(this.snapshotPath, 'utf-8'));
      this.events = Array.isArray(parsed) ? parsed : parsed.events || [];
      this.mtimeMs = mtimeMs;
      logger.info('Discovery snapshot loaded', { events: this.events.length, generatedAt: parsed.generatedAt || null });
    }
    return this.events;
  }

  /**
   * @param {string} category   normalized category of the bucket being built
   * @param {object[]} existing events already in that bucket
   * @param {object} opts       { days: range length, blacklist: fn(events) => events, today: 'YYYY-MM-DD' }
   * @returns {object[]} existing events followed by the discovery events not already listed
   */
  addTo(category, existing, { days = 30, blacklist = (e) => e, today = pacificDate() } = {}) {
    const last = pacificDate(days - 1, new Date(`${today}T12:00:00-08:00`));
    const byDate = new Map();
    for (const ev of existing) {
      const d = String(ev.startDate || '').slice(0, 10);
      if (!byDate.has(d)) byDate.set(d, []);
      byDate.get(d).push(tokens(ev.title));
    }
    const added = [];
    for (const raw of this.load()) {
      if (raw.category !== category) continue;
      let ev = raw;
      let date = String(ev.startDate || '').slice(0, 10);
      if (date < today) {
        const run = /^Runs through (\d{4}-\d{2}-\d{2})\./.exec(ev.description || '');
        if (!run || run[1] < today) continue;
        ev = { ...ev, startDate: `${today}T00:00:00`, _timeKnown: false };
        date = today;
      }
      if (date > last) continue;
      const t = tokens(ev.title);
      const sameDay = byDate.get(date) || [];
      if (sameDay.some((s) => sameTitle(t, s))) continue;
      sameDay.push(t);
      byDate.set(date, sameDay);
      added.push(ev);
    }
    return existing.concat(blacklist(added));
  }
}

export const discoveryClient = new DiscoveryClient();
