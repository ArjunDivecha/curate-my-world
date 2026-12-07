/**
 * tests/discovery-core.test.mjs
 * No-network tests for the discovery pipeline core: Bay Area matching, deterministic category rules,
 * dedupe/merge precedence, AppEvent output and Ticketmaster mapping.
 * Input fixture: /Users/arjundivecha/Dropbox/AAA Backup/A Working/Curate-My-World Squirtle/curate-events-api/tests/fixtures/discovery/ticketmaster_events_page.json
 * (a trimmed real Ticketmaster response). Run: node --test tests/discovery-core.test.mjs
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { inBayArea } from '../discovery/normalize/bayArea.js';
import { ruleCategory, classify } from '../discovery/normalize/classify.js';
import { dedupe } from '../discovery/normalize/dedupe.js';
import { toAppEvents, eventId } from '../discovery/normalize/output.js';
import { mapEvent, pacificToUtcMs } from '../discovery/sources/ticketmaster.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const fixture = JSON.parse(fs.readFileSync(path.join(HERE, 'fixtures/discovery/ticketmaster_events_page.json'), 'utf-8'));

const ev = (o) => ({ title: 'X', startLocal: '2026-12-10T20:00:00', timeKnown: true, endLocal: null, venue: '', address: '', city: 'Oakland', url: '', sourceUrl: '', source: 'exa', categoryHint: null, description: '', imageUrl: null, price: null, ...o });

test('Bay Area matching', () => {
  assert.deepEqual(inBayArea({ city: 'Oakland, CA 94612' }), { ok: true, city: 'Oakland', county: 'Alameda' });
  assert.deepEqual(inBayArea({ city: 'oakland' }), { ok: true, city: 'Oakland', county: 'Alameda' });
  assert.deepEqual(inBayArea({ city: 'Stanford' }), { ok: true, city: 'Stanford', county: 'Santa Clara' });
  assert.equal(inBayArea({ city: 'San Francisco, California 94103' }).county, 'San Francisco');
  assert.equal(inBayArea({ city: 'So. San Francisco' }).city, 'South San Francisco');
  assert.equal(inBayArea({ city: 'Point Reyes Station' }).county, 'Marin');
  assert.equal(inBayArea({ city: 'Castro Valley' }).county, 'Alameda');
  assert.equal(inBayArea({ city: 'St. Helena' }).county, 'Napa');
  assert.equal(inBayArea({ city: 'Sacramento' }).ok, false);
  assert.equal(inBayArea({ city: 'Santa Cruz' }).ok, false);
  assert.equal(inBayArea({ city: 'Richmond, VA' }).ok, false);
  assert.equal(inBayArea({ city: 'Reno', address: '1 Main St, Oakland, CA' }).ok, false, 'a non-empty unknown city is not rescued by the address');
});

test('Bay Area matching falls back to address then venue when city is empty', () => {
  assert.deepEqual(inBayArea({ city: '', address: '2120 Allston Way, Berkeley, CA 94704' }), { ok: true, city: 'Berkeley', county: 'Alameda' });
  assert.equal(inBayArea({ city: '', address: '100 Santa Clara St, Sacramento, CA' }).ok, false, 'street name is not a city');
  assert.equal(inBayArea({ city: '', address: '1 Santa Clara St' }).ok, false);
  assert.equal(inBayArea({ city: '', address: '', venue: 'Napa Valley Opera House' }).county, 'Napa');
  assert.equal(inBayArea({ city: '', address: '', venue: 'Somewhere' }).ok, false);
});

test('deterministic category rules', () => {
  const tm = (hint) => ruleCategory(ev({ source: 'ticketmaster', categoryHint: hint }));
  assert.equal(tm('Music / Rock / Pop'), 'music');
  assert.equal(tm('Arts & Theatre / Comedy / Comedy'), 'comedy');
  assert.equal(tm('Arts & Theatre / Dance / Dance'), 'dance');
  assert.equal(tm('Arts & Theatre / Theatre / Musical'), 'theatre');
  assert.equal(tm('Arts & Theatre / Classical / Classical/Vocal'), 'music');
  assert.equal(tm('Arts & Theatre / Opera / Opera'), 'theatre');
  assert.equal(tm('Arts & Theatre / Performance Art / Drag'), 'lgbtq');
  assert.equal(tm('Film / Family / Miscellaneous'), 'movies');
  assert.equal(tm('Miscellaneous / Family / Other'), 'kids');
  assert.equal(tm('Miscellaneous / Holiday / Holiday'), null);
  assert.equal(tm('Sports / Football / NFL'), 'other');
  assert.equal(tm(null), null);
  const dtb = (hint) => ruleCategory(ev({ source: 'dothebay', categoryHint: hint }));
  assert.equal(dtb('DJ/Parties'), 'music');
  assert.equal(dtb('Theatre & Performing Arts'), 'theatre');
  assert.equal(dtb('Food & Drink'), 'food');
  assert.equal(dtb('The Arts'), 'art');
  assert.equal(dtb('Lecture/Education'), 'lectures');
  assert.equal(dtb('Drag'), 'lgbtq');
  assert.equal(dtb('Outdoor & Recreation'), 'other');
  assert.equal(dtb('Variety'), null);
  assert.equal(dtb('Festival'), null);
  assert.equal(ruleCategory(ev({ source: 'foopee', categoryHint: 'music: indie rock' })), 'music');
  assert.equal(ruleCategory(ev({ source: 'exa', categoryHint: null })), null);
});

test('classify with noLlm leaves undecided events as other and uses rules', async () => {
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'disc-cls-'));
  const res = await classify([ev({ source: 'ticketmaster', categoryHint: 'Music / Rock / Pop' }), ev({ title: 'Mystery', source: 'exa' })], { cacheDir, noLlm: true });
  assert.deepEqual(res.events.map((e) => e.category), ['music', 'other']);
  assert.equal(res.stats.byRule, 1);
  assert.equal(res.stats.noLlmSkipped, 1);
});

test('classify uses the disk cache without calling the model', async () => {
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'disc-cls-'));
  fs.writeFileSync(path.join(cacheDir, 'categories.json'), JSON.stringify({ 'jazz night|blue note': 'music' }));
  const res = await classify([ev({ title: 'Jazz Night', venue: 'Blue Note', source: 'exa' })], { cacheDir, noLlm: false });
  assert.equal(res.events[0].category, 'music');
  assert.equal(res.stats.byCache, 1);
  assert.equal(res.stats.batches, 0);
});

test('dedupe merges one event from three sources with the right precedence', () => {
  const tm = ev({ source: 'ticketmaster', title: 'Khruangbin', venue: 'The Fox Theater', city: 'Oakland', startLocal: '2026-12-10T20:00:00', timeKnown: true, url: '', sourceUrl: 'https://api.tm', description: 'short', imageUrl: 'tm.jpg', price: '$50', category: 'music' });
  const dtb = ev({ source: 'dothebay', title: 'Khruangbin live', venue: 'Fox Theater Oakland', city: 'Oakland', startLocal: '2026-12-10T00:00:00', timeKnown: false, url: 'https://dothebay.com/e/1', description: 'a much longer description of the show', imageUrl: 'dtb.jpg', category: 'music' });
  const exa = ev({ source: 'exa', title: 'KHRUANGBIN', venue: '', city: 'Oakland', startLocal: '2026-12-10T19:30:00', timeKnown: true, url: 'https://exa.example/k', price: '$45', category: 'music' });
  const out = dedupe([exa, dtb, tm]);
  assert.equal(out.length, 1);
  const m = out[0];
  assert.equal(m.source, 'ticketmaster');
  assert.deepEqual(m._foundBy, ['ticketmaster', 'dothebay', 'exa']);
  assert.equal(m.startLocal, '2026-12-10T20:00:00', 'known time from the highest-priority source that has one');
  assert.equal(m.timeKnown, true);
  assert.equal(m.url, 'https://dothebay.com/e/1', 'first non-empty own-page url in priority order');
  assert.equal(m.description, 'a much longer description of the show');
  assert.equal(m.imageUrl, 'tm.jpg');
  assert.equal(m.price, '$50');
  assert.equal(m.venue, 'The Fox Theater');
});

test('a known time beats an unknown one regardless of priority', () => {
  const hi = ev({ source: 'ticketmaster', title: 'Opera Night Gala', venue: 'War Memorial', startLocal: '2026-12-10T00:00:00', timeKnown: false });
  const lo = ev({ source: 'exa', title: 'Opera Night Gala', venue: 'War Memorial', startLocal: '2026-12-10T19:00:00', timeKnown: true });
  const [m] = dedupe([hi, lo]);
  assert.equal(m.startLocal, '2026-12-10T19:00:00');
  assert.equal(m.timeKnown, true);
  assert.equal(m.source, 'ticketmaster');
});

test('dedupe does not merge different dates, different venues or one-word near-matches', () => {
  assert.equal(dedupe([ev({ title: 'Hamilton Musical', venue: 'Orpheum', startLocal: '2026-12-10T20:00:00' }), ev({ source: 'dothebay', title: 'Hamilton Musical', venue: 'Orpheum', startLocal: '2026-12-11T20:00:00' })]).length, 2);
  assert.equal(dedupe([ev({ title: 'Comedy Open Mic Night', venue: 'Punch Line', source: 'exa' }), ev({ source: 'dothebay', title: 'Comedy Open Mic Night', venue: 'Cobb Comedy Club' })]).length, 2);
  assert.equal(dedupe([ev({ title: 'Jazz', venue: 'Yoshis' }), ev({ source: 'dothebay', title: 'Jazz Brunch', venue: 'Yoshis' })]).length, 2, 'one-word title must match exactly');
  assert.equal(dedupe([ev({ title: 'Jazz', venue: 'Yoshis' }), ev({ source: 'dothebay', title: 'Jazz', venue: 'Yoshis' })]).length, 1);
  assert.equal(dedupe([ev({ title: 'Stand Up Show', venue: 'Cobb', startLocal: '2026-12-10T19:00:00' }), ev({ source: 'dothebay', title: 'Stand Up Show', venue: 'Cobb', startLocal: '2026-12-10T22:30:00' })]).length, 2, 'early and late show stay separate');
});

test('dedupe collapses exact repeats inside one source and is fast for 15,000 candidates', () => {
  const a = ev({ title: 'Repeat Event Here', venue: 'Hall' });
  assert.equal(dedupe([a, { ...a }, { ...a }]).length, 1);
  const many = Array.from({ length: 15000 }, (_, i) => ev({ title: `Act${i}a Act${i}b headliner`, venue: `Venue ${i % 300}`, startLocal: `2026-12-${String(10 + (i % 20)).padStart(2, '0')}T20:00:00`, source: i % 2 ? 'exa' : 'dothebay' }));
  const t = Date.now();
  assert.equal(dedupe(many).length, 15000);
  assert.ok(Date.now() - t < 10000, `dedupe took ${Date.now() - t} ms`);
});

test('output shape and stable ids', () => {
  const [m] = dedupe([ev({ source: 'dothebay', title: 'Khruangbin', venue: 'Fox Theater', city: 'Oakland', url: 'https://x/e', category: 'music', price: '$40', description: 'd' }), ev({ source: 'exa', title: 'Khruangbin', venue: 'Fox Theater', category: 'music' })]);
  const [a] = toAppEvents([m]);
  assert.deepEqual(Object.keys(a).sort(), ['_foundBy', '_timeKnown', 'address', 'category', 'city', 'description', 'endDate', 'eventUrl', 'externalUrl', 'id', 'imageUrl', 'location', 'price', 'source', 'startDate', 'ticketUrl', 'title', 'venue'].sort());
  assert.match(a.id, /^disc_[0-9a-f]{12}$/);
  assert.equal(a.location, 'Oakland, CA');
  assert.equal(a.startDate, '2026-12-10T20:00:00');
  assert.equal(a.eventUrl, 'https://x/e');
  assert.equal(a.ticketUrl, 'https://x/e');
  assert.equal(a.source, 'dothebay');
  assert.deepEqual(a._foundBy, ['dothebay', 'exa']);
  assert.equal(a._timeKnown, true);
  assert.equal(eventId(m), a.id, 'same input, same id');
  assert.equal(eventId({ ...m, title: 'KHRUANGBIN!' }), a.id, 'normalised title');
  const noUrl = toAppEvents([{ ...m, url: '', sourceUrl: 'https://src/page' }])[0];
  assert.equal(noUrl.eventUrl, 'https://src/page');
});

test('output ids stay unique for same title/date/venue at different times', () => {
  const x = { ...ev({ title: 'Slot', venue: 'V', category: 'music', _foundBy: ['exa'] }) };
  const y = { ...x, startLocal: '2026-12-10T22:00:00' };
  const [a, b] = toAppEvents([x, y]);
  assert.notEqual(a.id, b.id);
});

test('Pacific to UTC conversion handles both offsets', () => {
  assert.equal(new Date(pacificToUtcMs('2026-12-07', 0, 0, 0)).toISOString(), '2026-12-07T08:00:00.000Z');
  assert.equal(new Date(pacificToUtcMs('2026-07-07', 0, 0, 0)).toISOString(), '2026-07-07T07:00:00.000Z');
  assert.equal(new Date(pacificToUtcMs('2026-03-08', 23, 59, 59)).toISOString(), '2026-03-09T06:59:59.000Z');
});

test('Ticketmaster mapping from a real saved response', () => {
  const raws = fixture._embedded.events;
  assert.equal(raws.length, 5);
  const mapped = raws.map((r) => mapEvent(r));
  for (const m of mapped) assert.ok(m.event, `dropped: ${m.drop}`);
  const first = mapped[0].event;
  const raw = raws[0];
  assert.equal(first.title, raw.name);
  assert.equal(first.startLocal, `${raw.dates.start.localDate}T${raw.dates.start.localTime.slice(0, 5)}:00`, 'venue-local time used as is, not converted');
  assert.equal(first.timeKnown, true);
  assert.equal(first.source, 'ticketmaster');
  assert.equal(first.venue, raw._embedded.venues[0].name);
  assert.equal(first.city, raw._embedded.venues[0].city.name);
  assert.equal(first.url, raw.url);
  assert.ok(first.imageUrl?.startsWith('http'));
  const c = raw.classifications[0];
  assert.equal(first.categoryHint, [c.segment.name, c.genre?.name, c.subGenre?.name].filter((x) => x && x !== 'Undefined').join(' / '));
  assert.ok(mapped.some((m) => m.event.categoryHint.startsWith('Film')));
  assert.ok(mapped.some((m) => m.event.categoryHint.startsWith('Arts & Theatre / Comedy')));
});

test('Ticketmaster drops: no date, cancelled, TBA time, sports', () => {
  const base = fixture._embedded.events[0];
  const clone = (patch) => JSON.parse(JSON.stringify({ ...base, ...patch }));
  assert.equal(mapEvent(clone({ dates: { start: {}, status: { code: 'onsale' } } })).drop, 'no-date');
  assert.equal(mapEvent(clone({ dates: { ...base.dates, status: { code: 'cancelled' } } })).drop, 'cancelled');
  assert.equal(mapEvent(clone({ classifications: [{ segment: { name: 'Sports' } }] })).drop, 'sports');
  const tba = mapEvent(clone({ dates: { ...base.dates, start: { localDate: '2026-12-20', timeTBA: true } } })).event;
  assert.equal(tba.startLocal, '2026-12-20T00:00:00');
  assert.equal(tba.timeKnown, false);
  const noTime = mapEvent(clone({ dates: { ...base.dates, start: { localDate: '2026-12-20', noSpecificTime: true, localTime: '00:00:00' } } })).event;
  assert.equal(noTime.timeKnown, false);
});
