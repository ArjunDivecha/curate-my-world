/**
 * discovery/lib/event.js
 * CandidateEvent construction and validation (shape documented in discovery/README.md). No file I/O.
 */
const LOCAL_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00$/;

/** Today's date in Pacific time as 'YYYY-MM-DD', plus `days`. */
export function pacificDate(days = 0, now = new Date()) {
  const p = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
  const d = new Date(`${p}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** Convert an absolute instant (Date or ISO string with offset/Z) to a naive Pacific 'YYYY-MM-DDTHH:MM:00'. */
export function toPacificLocal(instant) {
  const d = instant instanceof Date ? instant : new Date(instant);
  if (isNaN(d.getTime())) return null;
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(d).map((x) => [x.type, x.value]));
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:00`;
}

/** Build a CandidateEvent, trimming strings. Returns null (never throws) when title or date is unusable. */
export function candidate(fields) {
  const title = String(fields.title || '').replace(/\s+/g, ' ').trim();
  const startLocal = fields.startLocal;
  if (!title || typeof startLocal !== 'string' || !LOCAL_RE.test(startLocal)) return null;
  const s = (v) => (v == null ? '' : String(v).replace(/\s+/g, ' ').trim());
  return {
    title, startLocal, timeKnown: fields.timeKnown !== false && !startLocal.endsWith('T00:00:00') ? true : Boolean(fields.timeKnown),
    endLocal: typeof fields.endLocal === 'string' && LOCAL_RE.test(fields.endLocal) ? fields.endLocal : null,
    venue: s(fields.venue), address: s(fields.address), city: s(fields.city),
    url: s(fields.url), sourceUrl: s(fields.sourceUrl), source: s(fields.source),
    categoryHint: fields.categoryHint ? s(fields.categoryHint) : null,
    description: s(fields.description).slice(0, 600), imageUrl: fields.imageUrl || null, price: fields.price ? s(fields.price) : null,
    evidence: fields.evidence ? s(fields.evidence) : null,
  };
}

export const inWindow = (ev, from, to) => ev.startLocal.slice(0, 10) >= from && ev.startLocal.slice(0, 10) <= to;
