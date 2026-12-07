/**
 * discovery/sources/uc_berkeley.js
 * UC Berkeley events (LiveWhale JSON, events.berkeley.edu). One call per page:
 *   https://events.berkeley.edu/live/json/events/start_date/<from>/end_date/<to>/response_fields/<fields>/max/5000?page=N
 * `max` must be large (it caps total results); the API pages at 100. Each item is one dated occurrence.
 * Selection rule: keep event_types Exhibits, Films, Lectures, Performing Arts. Items with no type or
 * type "Other" are kept only when a tag says lecture/talk/concert/performance/film/screening/exhibit/
 * reading/panel/symposium/festival/book. Dropped: Academic, Sports, "Exclude from Main Calendar",
 * Recreational Sports group (lap swim, open rec), canceled, online-only, building hours.
 * Exhibits and all-day items repeating on several days are emitted once on the first window day with
 * "Runs through <date>". City is Berkeley. Dates come with a Pacific offset (date_iso) -> toPacificLocal.
 * Inputs: the URL above (network). Outputs: none; this adapter writes no files.
 * Exports: name, fetchEvents, parseBerkeley (pure, used by tests).
 */
import { candidate, toPacificLocal } from '../lib/event.js';
import { fetchJson } from '../lib/http.js';

export const name = 'uc_berkeley';
const ROOT = 'https://events.berkeley.edu/live/json/events';
const FIELDS = 'event_types,location,tags,summary,group_title,status,cost,custom_admission_information';
const KEEP_TYPES = new Set(['exhibits', 'films', 'lectures', 'performing arts']);
const DROP_TYPES = new Set(['academic', 'sports', 'exclude from main calendar']);
const TAG_RE = /lecture|talk|concert|performance|film|screening|exhibit|reading|panel|symposium|festival|book|music|dance|theater|theatre/i;
const INTERNAL_RE = /seminar|colloquium|office hours|defense|dissertation|thesis|qualifying|training|deadline|group meeting|journal club|brown bag|capstone|info(rmation)? session/i;
const DROP_TAG_RE = /building hours|lap swim|open rec/i;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const decode = (s) => String(s || '').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/&nbsp;|&#160;/g, ' ');
const plain = (h) => decode(String(h || '').replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();

export function parseBerkeley(items, { from, to, sourceUrl = ROOT }) {
  const stats = { notWanted: 0, canceledOrOnline: 0, badDate: 0 };
  const seen = new Set();
  const groups = new Map(); // collapse key -> [{item, local}]
  const singles = [];
  for (const e of items) {
    const key = `${e.id}|${e.date_iso}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const types = (e.event_types || []).map((t) => t.toLowerCase());
    const tags = e.tags || [];
    const group = decode(e.group_title);
    if (e.is_canceled) { stats.canceledOrOnline++; continue; }
    if (e.is_online && !e.location) { stats.canceledOrOnline++; continue; }
    let keep = types.some((t) => KEEP_TYPES.has(t));
    const onlyLectures = keep && !types.some((t) => ['exhibits', 'films', 'performing arts'].includes(t));
    // Internal items: a lecture-only item that reads as a seminar, office hour, defense or training is dropped.
    if (onlyLectures && INTERNAL_RE.test(e.title || '')) keep = false;
    // Academic-typed items survive only when they are also a performance, film or exhibit (or a non-internal lecture).
    if (keep && types.includes('academic') && onlyLectures && INTERNAL_RE.test(e.title || '')) keep = false;
    if (!keep && !types.some((t) => DROP_TYPES.has(t)) && group !== 'Recreational Sports') {
      keep = tags.some((t) => TAG_RE.test(t)) && !tags.some((t) => DROP_TAG_RE.test(t)) && !INTERNAL_RE.test(e.title || '');
    }
    if (!keep) { stats.notWanted++; continue; }
    const local = toPacificLocal(e.date_iso);
    if (!local || local.slice(0, 10) < from || local.slice(0, 10) > to) { stats.badDate++; continue; }
    const collapse = e.is_all_day || types.includes('exhibits');
    if (collapse) {
      const k = `${e.title}|${e.location_title || e.location || ''}`;
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push({ e, local });
    } else singles.push({ e, local });
  }
  const events = [];
  const build = ({ e, local }, extra = '') => {
    const allDay = Boolean(e.is_all_day);
    const cost = e.cost ? plain(e.cost) : '';
    const price = cost ? (/^\d+(\.\d+)?$/.test(cost) ? `$${cost}` : cost) : (/free/i.test(plain(e.custom_admission_information)) ? 'Free' : null);
    return candidate({
      title: decode(e.title), startLocal: allDay ? `${local.slice(0, 10)}T00:00:00` : local, timeKnown: !allDay && !local.endsWith('T00:00:00'),
      endLocal: !allDay && e.date2_iso ? toPacificLocal(e.date2_iso) : null,
      venue: decode(e.location_title || e.location), address: '', city: 'Berkeley',
      url: e.url || '', sourceUrl, source: name, categoryHint: (e.event_types || []).join(', ') || (e.tags || []).slice(0, 3).join(', ') || null,
      description: `${extra}${plain(e.summary)}`, price,
    });
  };
  for (const s of singles) { const c = build(s); if (c) events.push(c); }
  for (const list of groups.values()) {
    list.sort((a, b) => a.local.localeCompare(b.local));
    const first = list[0];
    let extra = '';
    if (list.length > 1) {
      const re = first.e.repeats_end ? toPacificLocal(`${first.e.repeats_end.replace(' ', 'T')}Z`) : null;
      extra = `Runs through ${(re || list[list.length - 1].local).slice(0, 10)}. `;
    }
    const c = build(first, extra);
    if (c) events.push(c);
  }
  return { events, notes: Object.entries(stats).filter(([, n]) => n).map(([k, n]) => `${k}: ${n}`) };
}

export async function fetchEvents({ from, to, ctx }) {
  const items = [];
  let page = 1;
  let total = 1;
  let requests = 0;
  do {
    if (requests) await sleep(500);
    const json = await fetchJson(`${ROOT}/start_date/${from}/end_date/${to}/response_fields/${FIELDS}/max/5000?page=${page}`);
    requests++;
    if (!Array.isArray(json.data)) throw new Error('uc_berkeley: response has no data array');
    items.push(...json.data);
    total = json.meta?.total_pages || 1;
    page++;
  } while (page <= total);
  const { events, notes } = parseBerkeley(items, { from, to });
  ctx?.log?.(`uc_berkeley: ${requests} requests, ${items.length} raw, ${events.length} kept`);
  return { events, stats: { requests, notes: [`${items.length} raw occurrences fetched`, ...notes] } };
}
