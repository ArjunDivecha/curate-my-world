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
import { ruleCategory, classify, routineByPattern } from '../discovery/normalize/classify.js';
import { domainOf } from '../discovery/lib/domain.js';
import { loadRegistry, applyTrust } from '../discovery/normalize/trust.js';
import { loadStore, saveStore, upsertStore, publishable } from '../discovery/normalize/store.js';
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
  fs.writeFileSync(path.join(cacheDir, 'categories.json'), JSON.stringify({ 'jazz night|blue note': { c: 'music', r: false } }));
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
  assert.equal(dedupe([ev({ title: 'Jazz', venue: 'Yoshis', startLocal: '2026-12-10T11:00:00' }), ev({ source: 'dothebay', title: 'Jazz Brunch', venue: 'Yoshis', startLocal: '2026-12-10T12:00:00' })]).length, 2, 'one-word title must match exactly (first rule; the subset rule needs equal start times)');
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
  assert.deepEqual(Object.keys(a).sort(), ['_domains', '_foundBy', '_pages', '_timeKnown', 'routine', 'address', 'category', 'city', 'description', 'endDate', 'eventUrl', 'externalUrl', 'id', 'imageUrl', 'location', 'price', 'source', 'startDate', 'ticketUrl', 'title', 'venue'].sort());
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

// ---------------------------------------------------------------------------------------------
// Trust, routine listings and memory (2026-12-07)
// ---------------------------------------------------------------------------------------------
test('domainOf: registrable domain', () => {
  assert.equal(domainOf('https://www.eventbrite.com/e/123'), 'eventbrite.com');
  assert.equal(domainOf('https://sfstation.com/events'), 'sfstation.com');
  assert.equal(domainOf('https://events.sfstation.com/x?y=1'), 'sfstation.com');
  assert.equal(domainOf('https://www.timeout.co.uk/london/x'), 'timeout.co.uk');
  assert.equal(domainOf('https://a.b.c.example.com.au/p'), 'example.com.au');
  assert.equal(domainOf('HTTPS://WWW.Example.ORG/'), 'example.org');
  assert.equal(domainOf('not a url'), '');
  assert.equal(domainOf(''), '');
  assert.equal(domainOf(undefined), '');
});

test('dedupe provenance: _domains skip trusted sources, _pages are distinct and capped at 5', () => {
  const tm = ev({ source: 'ticketmaster', title: 'Khruangbin', venue: 'Fox Theater', sourceUrl: 'https://app.ticketmaster.com/api?x=1' });
  const e1 = ev({ source: 'exa', title: 'Khruangbin', venue: 'Fox Theater', sourceUrl: 'https://www.sfstation.com/a' });
  const e2 = ev({ source: 'parallel', title: 'Khruangbin', venue: 'Fox Theater', sourceUrl: 'https://events.sfstation.com/b' });
  const e3 = ev({ source: 'exa', title: 'Khruangbin', venue: 'Fox Theater', sourceUrl: 'https://eventbrite.com/c' });
  const [m] = dedupe([tm, e1, e2, e3]);
  assert.deepEqual(m._domains, ['eventbrite.com', 'sfstation.com']);
  assert.equal(m._pages.length, 4);
  assert.equal(new Set(m._pages).size, 4);
  const many = Array.from({ length: 8 }, (_, i) => ev({ source: 'exa', title: 'Same Show Tonight', venue: 'Hall', startLocal: '2026-12-10T20:00:00', sourceUrl: `https://site${i}.com/p` }));
  const [n] = dedupe(many);
  assert.equal(n._pages.length, 5);
  assert.equal(n._domains.length, 8, 'domains are not capped');
  const [t] = dedupe([tm]);
  assert.deepEqual(t._domains, []);
  // exact repeats inside one source keep the other page's domain
  const [r] = dedupe([ev({ source: 'exa', title: 'Repeat Event Here', venue: 'Hall', sourceUrl: 'https://one.com/a' }), ev({ source: 'exa', title: 'Repeat Event Here', venue: 'Hall', sourceUrl: 'https://two.com/b' })]);
  assert.deepEqual(r._domains, ['one.com', 'two.com']);
});

test('dedupe subset rule merges ZooLights and Remake variants at equal known times', () => {
  const a = ev({ title: 'ZooLights', venue: 'San Francisco Zoo', startLocal: '2026-12-10T17:00:00', source: 'dothebay' });
  const b = ev({ title: 'ZooLights at the San Francisco Zoo', venue: 'San Francisco Zoo', startLocal: '2026-12-10T17:00:00', source: 'exa' });
  assert.equal(dedupe([a, b]).length, 1);
  const c = ev({ title: 'Remake', venue: 'Roxie Theater', startLocal: '2026-12-10T19:00:00', source: 'dothebay' });
  const d = ev({ title: 'The Remake (1975)', venue: 'The Roxie Theater', startLocal: '2026-12-10T19:00:00', source: 'exa' });
  assert.equal(dedupe([c, d]).length, 1);
});

test('dedupe subset rule does not loosen: needs equal known times, matching venues, a real subset', () => {
  const base = { startLocal: '2026-12-10T17:00:00', timeKnown: true };
  const zl = (o) => ev({ title: 'ZooLights', venue: 'San Francisco Zoo', ...base, ...o });
  const zlLong = (o) => ev({ title: 'ZooLights at the San Francisco Zoo', venue: 'San Francisco Zoo', source: 'dothebay', ...base, ...o });
  assert.equal(dedupe([zl({}), zlLong({ startLocal: '2026-12-10T18:00:00' })]).length, 2, 'different times');
  assert.equal(dedupe([zl({ timeKnown: false, startLocal: '2026-12-10T00:00:00' }), zlLong({})]).length, 2, 'unknown time');
  assert.equal(dedupe([zl({ venue: '' }), zlLong({})]).length, 2, 'empty venue does not count');
  assert.equal(dedupe([zl({ venue: 'Oakland Zoo' }), zlLong({})]).length, 2, 'different venue');
  assert.equal(dedupe([zl({}), zlLong({ startLocal: '2026-12-11T17:00:00' })]).length, 2, 'different date');
  // different films at one cinema, different markets at one venue: no subset, no merge
  const film = (t, h) => ev({ title: t, venue: 'Roxie Theater', startLocal: `2026-12-10T${h}:00:00`, source: 'exa' });
  assert.equal(dedupe([film('Dune Part Two', '19'), film('Alien Romulus', '19')]).length, 2);
  assert.equal(dedupe([film('Dune Part Two', '19'), film('Dune Part Two', '23')]).length, 2, 'same film, two shows');
  const mk = (t) => ev({ title: t, venue: 'Ferry Building', startLocal: '2026-12-10T09:00:00', source: 'exa' });
  assert.equal(dedupe([mk('Saturday Farmers Market'), mk('Artisan Craft Market')]).length, 2);
});

test('routine title patterns: positives and the named negatives', () => {
  for (const t of ['Ferry Plaza Farmers Market', "Certified Farmers' Market", 'Storytime at Main Library', 'Baby Story Time', 'Happy Hour at Zeitgeist', 'Karaoke Night', 'Trivia Tuesday',
    'Comedy Open Mic', 'Bingo Night', 'Drop-in Pottery', 'Weekly Yoga Class', 'Faculty Office Hours', 'Daily Tours of the Mint', 'Weekly Meetup for Writers', 'Docent-led Tour']) assert.equal(routineByPattern(t), true, t);
  for (const t of ['Holiday Market', 'Artist Talk: Kehinde Wiley', 'Workshop with Ruth Asawa', 'Winter Craft Market', 'Night Market', 'The Nutcracker', 'Python Meetup', 'Khruangbin', 'Trivial Pursuit Gala', 'Open Studios Weekend', 'Classical Class Reunion Concert']) assert.equal(routineByPattern(t), false, t);
});

test('classify sets routine: pattern for rule-classified events, cached flag for cache hits, old cache entries are misses', async () => {
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'disc-cls-'));
  fs.writeFileSync(path.join(cacheDir, 'categories.json'), JSON.stringify({ 'jazz brunch|blue note': { c: 'music', r: true }, 'old entry|somewhere': 'music' }));
  const res = await classify([
    ev({ title: 'Karaoke Night', source: 'ticketmaster', categoryHint: 'Music / Pop' }),
    ev({ title: 'Khruangbin', source: 'ticketmaster', categoryHint: 'Music / Rock' }),
    ev({ title: 'Jazz Brunch', venue: 'Blue Note', source: 'exa' }),
    ev({ title: 'Old Entry', venue: 'Somewhere', source: 'exa' }),
    ev({ title: 'Trivia Night', venue: 'Bar', source: 'exa' }),
  ], { cacheDir, noLlm: true });
  assert.deepEqual(res.events.map((e) => e.routine), [true, false, true, false, true]);
  assert.equal(res.stats.byCache, 1, 'only the new-format entry hits');
  assert.equal(res.events[2].category, 'music');
  assert.equal(res.events[3].category, 'other', 'old-format entry was a miss (noLlm leaves it other)');
  assert.equal(res.stats.routineByPattern, 2);
  assert.equal(res.stats.routineByCache, 1);
  assert.equal(res.stats.routineTotal, 3);
});

const REG = { updatedAt: 't', domains: { 'good.com': { trust: 'trusted' }, 'meh.com': { trust: 'standard' }, 'bad.com': { trust: 'blocked' }, 'good2.com': { trust: 'trusted' } } };
const ae = (o) => ({ id: `disc_${Math.random().toString(16).slice(2, 14)}`, title: 'T', venue: 'Hall', category: 'music', startDate: '2026-12-10T20:00:00', _foundBy: ['exa'], _domains: [], routine: false, ...o });

test('trust gate: each reason and each _trust kind', () => {
  const evs = [
    ae({ title: 'src', _foundBy: ['ticketmaster'] }),
    ae({ title: 'tdom', _domains: ['good.com'] }),
    ae({ title: 'corr', _domains: ['meh.com', 'other.org'] }),
    ae({ title: 'single', _domains: ['meh.com'] }),
    ae({ title: 'blockedonly', _domains: ['bad.com'] }),
    ae({ title: 'blockedplusone', _domains: ['bad.com', 'meh.com'] }),
    ae({ title: 'srcplusblocked', _foundBy: ['dothebay', 'exa'], _domains: ['bad.com'] }),
    ae({ title: 'routine src', _foundBy: ['ticketmaster'], routine: true }),
    ae({ title: 'routine kids', _foundBy: ['ticketmaster'], routine: true, category: 'kids' }),
    ae({ title: 'AMC showtime', _foundBy: ['ticketmaster'], category: 'movies', venue: 'AMC Metreon 16' }),
    ae({ title: 'indie film', _foundBy: ['ticketmaster'], category: 'movies', venue: 'Roxie Theater' }),
  ];
  const copy = JSON.parse(JSON.stringify(evs));
  const { shown, heldBack, dropped } = applyTrust(evs, REG);
  assert.deepEqual(evs, copy, 'inputs are not mutated');
  const t = (arr, title) => arr.find((e) => e.title === title);
  assert.equal(t(shown, 'src')._trust, 'source');
  assert.equal(t(shown, 'tdom')._trust, 'trusted_domain');
  assert.equal(t(shown, 'corr')._trust, 'corroborated');
  assert.equal(t(heldBack, 'single').reason, 'uncorroborated');
  assert.equal(t(heldBack, 'blockedonly').reason, 'blocked_only');
  assert.equal(t(heldBack, 'blockedplusone').reason, 'uncorroborated', 'blocked domain is ignored, one domain is left');
  assert.deepEqual(t(heldBack, 'blockedplusone')._domains, ['meh.com']);
  assert.equal(t(shown, 'srcplusblocked')._trust, 'source');
  assert.deepEqual(t(shown, 'srcplusblocked')._domains, []);
  assert.equal(t(heldBack, 'routine src').reason, 'routine');
  assert.equal(t(shown, 'routine kids'), undefined, 'showInCategories is empty, so routine kids is held too');
  assert.equal(t(heldBack, 'routine kids').reason, 'routine');
  assert.equal(dropped.length, 1);
  assert.equal(dropped[0].reason, 'multiplex');
  assert.ok(t(shown, 'indie film'), 'non-multiplex movie venue is kept');
  assert.equal(shown.length + heldBack.length + dropped.length, evs.length);
});

test('trust gate: the registry adapter is trusted through its domain, not as a source', () => {
  const { shown, heldBack } = applyTrust([ae({ title: 'via registry', _foundBy: ['registry'], _domains: ['good.com'] }), ae({ title: 'registry unlisted', _foundBy: ['registry'], _domains: ['meh.com'] })], REG);
  assert.equal(shown[0]._trust, 'trusted_domain');
  assert.equal(heldBack[0].reason, 'uncorroborated');
});

test('loadRegistry: reads the file, and a missing or malformed one throws', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'disc-reg-'));
  assert.throws(() => loadRegistry(dir), /not readable/);
  fs.mkdirSync(path.join(dir, 'data'));
  const f = path.join(dir, 'data', 'discovery-source-registry.json');
  fs.writeFileSync(f, JSON.stringify(REG));
  assert.deepEqual(loadRegistry(dir), REG);
  fs.writeFileSync(f, '{"domains": {"x.com": {"trust": "maybe"}}}');
  assert.throws(() => loadRegistry(dir), /invalid trust/);
  fs.writeFileSync(f, '{nope');
  assert.throws(() => loadRegistry(dir), /not valid JSON/);
  fs.writeFileSync(f, '{}');
  assert.throws(() => loadRegistry(dir), /no "domains"/);
});

test('event store: firstSeen kept, lastSeen updated, stale not published, past events pruned, atomic file', () => {
  const day = (n) => new Date(Date.UTC(2026, 11, 1 + n, 20, 0, 0));   // noon-ish Pacific
  const a = ae({ id: 'disc_aaa', title: 'A v1', startDate: '2026-12-10T20:00:00' });
  const b = ae({ id: 'disc_bbb', title: 'B', startDate: '2026-12-12T20:00:00' });
  const h = ae({ id: 'disc_hhh', title: 'H', startDate: '2026-12-12T20:00:00', reason: 'routine' });
  let s = upsertStore({ updatedAt: null, events: {} }, [a, b], [h], { now: day(0) });
  assert.equal(s.events.disc_aaa.firstSeen, day(0).toISOString());
  assert.equal(s.events.disc_hhh.status, 'held');
  assert.equal(s.events.disc_hhh.reason, 'routine');
  assert.equal(s.events.disc_aaa.reason, null);
  // 3 days later A is seen again with a new title; B is not seen
  s = upsertStore(s, [{ ...a, title: 'A v2' }], [], { now: day(3) });
  assert.equal(s.events.disc_aaa.firstSeen, day(0).toISOString(), 'firstSeen kept');
  assert.equal(s.events.disc_aaa.lastSeen, day(3).toISOString());
  assert.equal(s.events.disc_aaa.event.title, 'A v2', 'fields replaced by the newer record');
  assert.equal(s.events.disc_bbb.lastSeen, day(0).toISOString(), 'unseen events keep their old lastSeen');
  const win = { from: '2026-12-01', to: '2026-12-30' };
  assert.deepEqual(publishable(s, { ...win, now: day(3) }).map((e) => e.id).sort(), ['disc_aaa', 'disc_bbb'], 'held events are never published');
  // 9 days after day 0: B was last seen 9 days ago (> 8) and is stale; A seen 6 days ago is fine
  assert.deepEqual(publishable(s, { ...win, now: day(9) }).map((e) => e.id), ['disc_aaa']);
  assert.deepEqual(publishable(s, { from: '2026-12-11', to: '2026-12-30', now: day(3) }).map((e) => e.id), ['disc_bbb'], 'window applies');
  // a shown event that is later held back stops being published
  s = upsertStore(s, [], [{ ...a, reason: 'uncorroborated' }], { now: day(4) });
  assert.equal(s.events.disc_aaa.status, 'held');
  assert.ok(!publishable(s, { ...win, now: day(4) }).some((e) => e.id === 'disc_aaa'));
  // pruning: records whose date is more than 7 days in the past are dropped
  s = upsertStore(s, [], [], { now: new Date(Date.UTC(2026, 11, 20, 20)) });
  assert.equal(s.events.disc_aaa, undefined);
  assert.equal(s.events.disc_bbb, undefined);
  s = upsertStore(s, [ae({ id: 'disc_ccc', startDate: '2026-12-13T20:00:00' })], [], { now: new Date(Date.UTC(2026, 11, 20, 20)) });
  assert.ok(s.events.disc_ccc, 'a date 7 days back is still kept');
  // file round trip; missing file is empty; corrupt file throws
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'disc-store-'));
  const f = path.join(dir, 'store.json');
  assert.deepEqual(loadStore(f), { updatedAt: null, events: {} });
  saveStore(f, s);
  assert.deepEqual(Object.keys(loadStore(f).events), Object.keys(s.events));
  assert.equal(loadStore(f).pruned, undefined);
  assert.deepEqual(fs.readdirSync(dir), ['store.json'], 'no temp files left behind');
  fs.writeFileSync(f, '{broken');
  assert.throws(() => loadStore(f), /refusing to overwrite/);
});
