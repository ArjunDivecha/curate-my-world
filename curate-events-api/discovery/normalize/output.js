/**
 * discovery/normalize/output.js
 * Converts merged events to the AppEvent shape documented in
 * /Users/arjundivecha/Dropbox/AAA Backup/A Working/Curate-My-World Squirtle/curate-events-api/discovery/README.md. No file I/O.
 *
 * Besides the fields in README.md, each AppEvent carries `routine` (classifier flag), `_domains` and `_pages`
 * (provenance from dedupe) for the trust gate; applyTrust adds `_trust`.
 *
 * id = "disc_" + first 12 hex chars of sha1(normalised title | Pacific date | normalised venue); if two
 * different events in one output would share an id (same title/date/venue at different times), the later
 * ones hash the full start time as well, so ids are unique and still stable between runs.
 */
import crypto from 'crypto';
import { norm } from '../lib/text.js';

const h = (s) => crypto.createHash('sha1').update(s).digest('hex').slice(0, 12);

export function eventId(ev, withTime = false) {
  return `disc_${h(`${norm(ev.title)}|${withTime ? ev.startLocal : ev.startLocal.slice(0, 10)}|${norm(ev.venue)}`)}`;
}

export function toAppEvents(merged) {
  const used = new Set();
  return merged.map((ev) => {
    let id = eventId(ev);
    if (used.has(id)) id = eventId(ev, true);
    used.add(id);
    const link = ev.url || ev.sourceUrl || '';
    return {
      id, title: ev.title, venue: ev.venue || '', city: ev.city || '', location: ev.city ? `${ev.city}, CA` : 'CA',
      address: ev.address || '', source: ev.source, category: ev.category, startDate: ev.startLocal, endDate: ev.endLocal || null,
      eventUrl: link, externalUrl: link, ticketUrl: link, description: ev.description || '', imageUrl: ev.imageUrl || null,
      price: ev.price || null, _foundBy: ev._foundBy || [ev.source], _domains: ev._domains || [], _pages: ev._pages || [],
      routine: Boolean(ev.routine), _timeKnown: Boolean(ev.timeKnown),
    };
  });
}
