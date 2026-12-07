/**
 * tests/discovery-search.test.mjs
 * No-network tests for the discovery search adapters: Google Events date parsing and mapping against
 * saved real SerpApi responses (tests/fixtures/discovery/), the page-extractor checks (evidence,
 * time literals, window filter, ongoing/area drops), query building, the SerpApi budget guard, the weekly
 * search-sweep decision and window selection, and the registry adapter's loading and past-date URL skip.
 * Run: node --test tests/discovery-search.test.mjs
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { parseWhen, mapEvent, callAllowed, sweepDue, currentState, queryList } from '../discovery/sources/google_events.js';
import { realDate, validate, timeLiteral, evidenceOk, norm, expand } from '../discovery/extract/pageExtractor.js';
import os from 'node:os';
import { buildQueries, selectWindows, searchSweepDue, runSearchSource } from '../discovery/extract/searchCommon.js';
import { loadRegistry, trustedPages, urlDate, isPastDatedUrl, htmlToText } from '../discovery/sources/registry.js';
import { GOOGLE_EVENTS, SEARCH } from '../discovery/config.js';

const FX = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures/discovery');
const load = (f) => JSON.parse(fs.readFileSync(path.join(FX, f), 'utf-8')).events_results;
const FROM = '2026-12-06'; const TO = '2027-01-05';

test('parseWhen: real SerpApi variants', () => {
  assert.deepEqual(parseWhen({ start_date: 'Dec 10', when: 'Dec 10, 7:00 PM' }, FROM), { date: '2026-12-10', time: '19:00', endTime: null });
  assert.deepEqual(parseWhen({ start_date: 'Dec 12', when: 'Dec 12, 11:00 AM' }, FROM), { date: '2026-12-12', time: '11:00', endTime: null });
  assert.deepEqual(parseWhen({ start_date: 'Dec 8', when: 'Dec 8' }, FROM), { date: '2026-12-08', time: null, endTime: null });
});
test('parseWhen: year rolls to the next year when the date is before `from`', () => {
  assert.equal(parseWhen({ start_date: 'Jan 29', when: 'Jan 29' }, FROM).date, '2027-01-29');
  assert.equal(parseWhen({ start_date: 'Jan 2', when: 'Jan 2, 8:00 PM' }, FROM).date, '2027-01-02');
});
test('parseWhen: weekday prefix and ranges', () => {
  assert.deepEqual(parseWhen({ when: 'Sat, Dec 12, 8 – 10 PM' }, FROM), { date: '2026-12-12', time: '20:00', endTime: '22:00' });
  assert.deepEqual(parseWhen({ when: 'Dec 12, 11 – 1 PM' }, FROM), { date: '2026-12-12', time: '11:00', endTime: '13:00' });
  assert.equal(parseWhen({ when: 'Dec 12, 11 PM – 1 AM' }, FROM).time, '23:00');
  assert.equal(parseWhen({ when: 'Fri, Dec 11, 7:30 PM' }, FROM).time, '19:30');
  assert.equal(parseWhen({ when: 'Dec 12 – 14' }, FROM).time, null);
  assert.equal(parseWhen({ when: 'Dec 12, 12:00 AM' }, FROM).time, '00:00');
  assert.equal(parseWhen({ when: 'Dec 12, 12 PM' }, FROM).time, '12:00');
  assert.equal(parseWhen({ when: 'garbage' }, FROM), null);
  assert.equal(parseWhen({ when: 'Feb 30' }, FROM), null);
});
test('mapEvent: saved Berkeley response maps every field', () => {
  const items = load('serpapi_events_berkeley.json');
  const evs = items.map((it) => mapEvent(it, { from: FROM, phrase: 'concerts', sourceUrl: 'https://serpapi.com/x' }));
  assert.ok(evs.every(Boolean));
  const chanticleer = evs.find((e) => e.title === 'Chanticleer');
  assert.equal(chanticleer.startLocal, '2026-12-12T19:00:00');
  assert.equal(chanticleer.timeKnown, true);
  assert.equal(chanticleer.venue, 'First Congregational Church of Berkeley');
  assert.equal(chanticleer.city, 'Berkeley');
  assert.match(chanticleer.url, /^https:\/\/www\.bandsintown\.com/);
  assert.equal(chanticleer.categoryHint, 'concerts');
  assert.equal(chanticleer.source, 'google_events');
});
test('mapEvent: date-only event has timeKnown false and T00:00:00', () => {
  const items = load('serpapi_events_mixed.json');
  const e = mapEvent(items[1], { from: FROM, phrase: 'x', sourceUrl: '' });
  assert.equal(e.startLocal, '2026-12-08T00:00:00');
  assert.equal(e.timeKnown, false);
});
test('mapEvent: three-part address gives street and city; price kept', () => {
  const e = mapEvent({ title: 'T', date: { when: 'Dec 9, 8:00 PM' }, venue: { name: 'V' }, address: ['V', '1 Main St', 'Oakland, CA'], price: '$20' }, { from: FROM, phrase: 'p', sourceUrl: '' });
  assert.equal(e.address, '1 Main St'); assert.equal(e.city, 'Oakland'); assert.equal(e.price, '$20');
});

const PAGE = 'Bay Area Listings. Fri Dec 11 - Jazz Night at The Freight, doors 7:30 pm. Sat Jan 30 - Late Show at Slim\'s. Open daily: Mural Exhibit. Nashville Show at the Ryman Dec 12.';
const base = { text: PAGE, title: '', url: 'https://example.com/list', from: FROM, to: TO };
const ev = (o) => ({ title: 'Jazz Night', venue: 'The Freight', city: 'Berkeley', dates: ['2026-12-11'], time: '19:30', event_url: null, bay_area: true, ongoing: false, evidence: 'Fri Dec 11 - Jazz Night at The Freight', ...o });

test('evidence check: verbatim after normalising, and >= 12 normalised chars', () => {
  const hay = norm(PAGE);
  assert.equal(evidenceOk('Fri Dec 11 - JAZZ night at the freight!', hay), true);
  assert.equal(evidenceOk('Jazz Night happens at Yoshi\'s', hay), false);
  assert.equal(evidenceOk('Dec 11', hay), false); // too short
});
test('time literal check accepts common written forms and rejects absent times', () => {
  assert.equal(timeLiteral('19:30', 'doors 7:30 pm'), true);
  assert.equal(timeLiteral('19:30', 'doors 7:30pm'), true);
  assert.equal(timeLiteral('19:30', 'doors 19:30'), true);
  assert.equal(timeLiteral('19:00', 'starts at 7pm'), true);
  assert.equal(timeLiteral('19:00', 'starts at 7 p.m.'), true);
  assert.equal(timeLiteral('12:00', 'lunch at noon'), true);
  assert.equal(timeLiteral('20:00', 'doors 7:30 pm'), false);
  assert.equal(timeLiteral('19:00', 'Dec 17'), false);
});
test('validate: keeps a good event with a literal time', () => {
  const { events, drops } = validate([ev()], base);
  assert.equal(events.length, 1); assert.equal(events[0].time, '19:30'); assert.equal(drops.timesKept, 1);
});
test('validate: invented time is nulled but event kept', () => {
  const { events, drops } = validate([ev({ time: '21:00' })], base);
  assert.equal(events[0].time, null); assert.equal(drops.timesRejected, 1);
});
test('validate: window filter keeps in-window dates and drops an event with none', () => {
  const r1 = validate([ev({ dates: ['2026-12-11', '2027-02-01', 'Dec 11', '2026-12-05'] })], base);
  assert.deepEqual(r1.events[0].dates, ['2026-12-11']);
  const r2 = validate([ev({ dates: ['2027-02-01'] })], base);
  assert.equal(r2.events.length, 0); assert.equal(r2.drops.date, 1);
});
test('validate: bad evidence, outside Bay Area, ongoing are dropped and counted', () => {
  const r = validate([ev({ evidence: 'This sentence is not on the page at all' }), ev({ bay_area: false }), ev({ ongoing: true }), ev({ bay_area: 'yes' })], base);
  assert.equal(r.events.length, 0);
  assert.deepEqual([r.drops.evidence, r.drops.area, r.drops.ongoing], [1, 2, 1]);
});
test('validate: event_url kept only if it appears in the page text', () => {
  const text = `${PAGE} Tickets: https://tix.example.com/e/42.`;
  assert.equal(validate([ev({ event_url: 'https://tix.example.com/e/42' })], { ...base, text }).events[0].url, 'https://tix.example.com/e/42');
  assert.equal(validate([ev({ event_url: 'https://invented.example.com/x' })], { ...base, text }).events[0].url, null);
});
test('expand: one CandidateEvent per date; unknown time -> T00:00:00 timeKnown false', () => {
  const out = expand([{ title: 'Run', venue: 'V', city: 'SF', dates: ['2026-12-11', '2026-12-12'], time: null, evidence: 'e', url: null }], { source: 'exa', sourceUrl: 'https://x' });
  assert.equal(out.length, 2); assert.equal(out[0].startLocal, '2026-12-11T00:00:00'); assert.equal(out[0].timeKnown, false); assert.equal(out[0].categoryHint, null);
});

test('buildQueries: window text and window cut at `to`', () => {
  const qs = buildQueries('2026-12-06', '2027-01-05');
  assert.ok(qs.length > 0);
  assert.match(qs[0].query, /in San Francisco between December 6 and December 12, 2026, with venue, date and time$/);
  assert.ok(qs.every((q) => q.keywords.length >= 1));
  assert.equal(buildQueries('2026-12-06', '2026-12-10').length, 12 * 4 * 1);
});

test('budget guard: sweep cadence', () => {
  const now = new Date('2026-12-10T12:00:00Z');
  assert.equal(sweepDue({ lastSweepAt: null }, GOOGLE_EVENTS, now).due, true);
  assert.equal(sweepDue({ lastSweepAt: '2026-12-08T12:00:00Z' }, GOOGLE_EVENTS, now).due, false);
  assert.equal(sweepDue({ lastSweepAt: '2026-12-03T12:00:00Z' }, GOOGLE_EVENTS, now).due, true);
  assert.equal(sweepDue({ lastSweepAt: '2026-12-08T12:00:00Z' }, GOOGLE_EVENTS, now, { forceSweep: true }).due, true);
});
test('budget guard: monthly cap, account floor, month rollover', () => {
  const now = new Date('2026-12-10T12:00:00Z');
  const cfg = { ...GOOGLE_EVENTS, monthlyCap: 950 };
  assert.equal(callAllowed({ month: '2026-12', searches: 949 }, cfg, now, 500).ok, true);
  assert.equal(callAllowed({ month: '2026-12', searches: 950 }, cfg, now, 500).ok, false);
  assert.equal(callAllowed({ month: '2026-12', searches: 10 }, cfg, now, 19).ok, false);
  assert.equal(callAllowed({ month: '2026-12', searches: 10 }, cfg, now, 20).ok, true);
  assert.equal(callAllowed({ month: '2026-11', searches: 999 }, cfg, now, 500).ok, true); // new month, counter resets
  assert.deepEqual(currentState({ month: '2026-11', searches: 999, lastSweepAt: 'x' }, now), { month: '2026-12', searches: 0, lastSweepAt: 'x' });
});
test('query list size matches config (19 phrases x 12 cities)', () => { assert.equal(queryList().length, GOOGLE_EVENTS.phrases.length * GOOGLE_EVENTS.cities.length); });

// ---------- weekly search cadence and window selection ----------
test('search sweep decision: absent, fresh, stale, forced, unreadable', () => {
  const now = new Date('2026-12-10T12:00:00Z');
  assert.equal(searchSweepDue(undefined, SEARCH, now).due, true);
  assert.equal(searchSweepDue({}, SEARCH, now).due, true);
  assert.equal(searchSweepDue({ lastSweepAt: '2026-12-08T12:00:00Z' }, SEARCH, now).due, false);
  assert.equal(searchSweepDue({ lastSweepAt: '2026-12-04T12:00:00Z' }, SEARCH, now).due, true);   // exactly 6 days
  assert.equal(searchSweepDue({ lastSweepAt: '2026-12-04T12:01:00Z' }, SEARCH, now).due, false);  // just under 6 days
  assert.equal(searchSweepDue({ lastSweepAt: '2026-12-08T12:00:00Z' }, SEARCH, now, { forceSweep: true }).due, true);
  assert.equal(searchSweepDue({ lastSweepAt: 'garbage' }, SEARCH, now).due, true);
});
test('selectWindows: 14-day run uses two windows, 30-day run four, last clipped to `to`', () => {
  assert.deepEqual(selectWindows('2026-12-07', '2026-12-20'), [['2026-12-07', '2026-12-13'], ['2026-12-14', '2026-12-20']]);
  const w30 = selectWindows('2026-12-07', '2027-01-05');
  assert.equal(w30.length, 4);
  assert.deepEqual(w30[3], ['2026-12-28', '2027-01-05']);
  assert.deepEqual(selectWindows('2026-12-07', '2026-12-17'), [['2026-12-07', '2026-12-13'], ['2026-12-14', '2026-12-17']]); // clipped
  assert.deepEqual(selectWindows('2026-12-07', '2026-12-07'), [['2026-12-07', '2026-12-07']]);
});
test('buildQueries: a 14-day run builds queries for two windows only', () => {
  const qs = buildQueries('2026-12-07', '2026-12-20');
  assert.equal(qs.length, 12 * 4 * 2);
  assert.equal(buildQueries('2026-12-07', '2027-01-05').length, 12 * 4 * 4);
});
test('runSearchSource: skipped sweep returns saved candidates re-filtered to the window; capped sweep writes no state', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'search-'));
  const saved = [
    { title: 'A', startLocal: '2026-12-10T00:00:00', sourceUrl: 'https://x.com/a', source: 'exa' },
    { title: 'B', startLocal: '2027-02-01T00:00:00', sourceUrl: 'https://x.com/b', source: 'exa' },
  ];
  fs.writeFileSync(path.join(dir, 'exa_last.json'), JSON.stringify({ sweptAt: 'x', events: saved }));
  fs.writeFileSync(path.join(dir, 'search_state.json'), JSON.stringify({ exa: { lastSweepAt: new Date().toISOString() } }));
  const stats = { notes: [] };
  let called = 0;
  const out = await runSearchSource({ name: 'exa', from: '2026-12-07', to: '2026-12-20', ctx: { cacheDir: dir }, search: async () => { called++; return { pages: [] }; }, stats });
  assert.equal(called, 0);
  assert.deepEqual(out.events.map((e) => e.title), ['A']);
  assert.match(out.stats.notes[0], /no sweep/);
  // due but no saved file is a failure, not an empty list
  fs.writeFileSync(path.join(dir, 'search_state.json'), JSON.stringify({ exa: { lastSweepAt: new Date().toISOString() } }));
  fs.rmSync(path.join(dir, 'exa_last.json'));
  await assert.rejects(runSearchSource({ name: 'exa', from: '2026-12-07', to: '2026-12-20', ctx: { cacheDir: dir }, search: async () => ({ pages: [] }), stats: { notes: [] } }), /no saved sweep/);
  // a capped sweep (forced) runs the searches but leaves state, last and pages files alone
  fs.rmSync(path.join(dir, 'search_state.json'));
  const out2 = await runSearchSource({ name: 'exa', from: '2026-12-07', to: '2026-12-20', ctx: { cacheDir: dir, limits: { maxSearches: 2 } }, search: async () => { called++; return { pages: [] }; }, stats: { notes: [] } });
  assert.equal(called, 2); assert.equal(out2.stats.sweep, 'capped');
  assert.deepEqual(fs.readdirSync(dir).sort(), []);
});

// ---------- registry adapter ----------
test('urlDate / isPastDatedUrl: full dates in the path only', () => {
  assert.equal(urlDate('https://x.com/2026/11/14/show'), '2026-11-14');
  assert.equal(urlDate('https://x.com/events/2026-11-14'), '2026-11-14');
  assert.equal(urlDate('https://www.sfstation.com/music/calendar/12-19-2026'), '2026-12-19');
  assert.equal(urlDate('https://x.com/calendar/2026-11/'), null);          // month only
  assert.equal(urlDate('https://x.com/p?date=2026-01-01'), null);          // query string ignored
  assert.equal(urlDate('https://x.com/e/12026-11-145'), null);             // digits run on
  assert.equal(urlDate('https://x.com/2026/13/40/'), null);                // not a date
  assert.equal(isPastDatedUrl('https://x.com/2026/11/14/', '2026-12-07'), true);
  assert.equal(isPastDatedUrl('https://x.com/events/2026-12-07', '2026-12-07'), false); // today is not past
  assert.equal(isPastDatedUrl('https://x.com/events/2026-12-19', '2026-12-07'), false);
  assert.equal(isPastDatedUrl('https://x.com/calendar/', '2026-12-07'), false);
});
test('registry loading: trusted only, per-domain page cap, bad urls and duplicates dropped, missing file throws', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reg-'));
  const file = path.join(dir, 'registry.json');
  fs.writeFileSync(file, JSON.stringify({ updatedAt: 'x', domains: {
    'a.com': { trust: 'trusted', kind: 'x', urls: ['https://a.com/1', 'https://a.com/2', 'https://a.com/3', 'ftp://a.com/no', 'https://a.com/1'], note: '' },
    'b.com': { trust: 'standard', urls: ['https://b.com/1'] },
    'c.com': { trust: 'blocked', urls: ['https://c.com/1'] },
    'd.com': { trust: 'trusted', urls: ['https://d.com/1'] },
    'e.com': { trust: 'trusted' },
  } }));
  const reg = loadRegistry(file);
  assert.deepEqual(trustedPages(reg, 2).map((p) => p.url), ['https://a.com/1', 'https://a.com/2', 'https://d.com/1']);
  assert.equal(trustedPages(reg, 12).length, 4);
  assert.throws(() => loadRegistry(path.join(dir, 'nope.json')), /cannot read registry file/);
  fs.writeFileSync(file, '{not json'); assert.throws(() => loadRegistry(file), /not valid JSON/);
  fs.writeFileSync(file, '{"domains": 3}'); assert.throws(() => loadRegistry(file), /no "domains"/);
});
test('htmlToText: strips scripts and styles, keeps visible text', () => {
  const { title, text } = htmlToText('<html><head><title>Cal</title><style>.a{}</style></head><body><script>var x=1</script><h1>Dec 11</h1><p>Jazz   Night at 7:30 pm</p></body></html>');
  assert.equal(title, 'Cal');
  assert.match(text, /Jazz Night at 7:30 pm/); assert.doesNotMatch(text, /var x|\.a\{/);
});

test('run_through: a range-only run is one candidate on its first date with the note; explicit dates give one per date', () => {
  const text = `${PAGE} Alice in Wonderland Panto, Presidio Theatre. Now - December 27.`;
  const run = { title: 'Alice in Wonderland Panto', dates: ['2026-12-08', '2026-12-09', '2026-12-10'], run_through: '2026-12-27', time: null, evidence: 'Alice in Wonderland Panto, Presidio Theatre' };
  const { events } = validate([ev(run)], { ...base, text });
  assert.equal(events[0].runThrough, '2026-12-27'); assert.deepEqual(events[0].dates, ['2026-12-08']);
  const out = expand(events, { source: 'registry', sourceUrl: 'https://x' });
  assert.equal(out.length, 1); assert.equal(out[0].startLocal, '2026-12-08T00:00:00'); assert.equal(out[0].endLocal, null);
  assert.match(out[0].description, /^Runs through 2026-12-27\./);
  // explicit performance dates: one per date, no note
  const two = validate([ev({ dates: ['2026-12-11', '2026-12-12'], run_through: null })], base).events;
  const out2 = expand(two, { source: 'registry', sourceUrl: 'https://x' });
  assert.equal(out2.length, 2); assert.equal(out2[0].description, '');
  // invalid run_through (not a date, or before the event date) is dropped and the dates are kept
  for (const bad of ['soon', '2026-02-30', '2026-12-01']) {
    const r = validate([ev({ dates: ['2026-12-11', '2026-12-12'], run_through: bad })], base).events[0];
    assert.equal(r.runThrough, null); assert.equal(r.dates.length, 2);
  }
  assert.equal(realDate('2026-12-31'), true); assert.equal(realDate('2026-13-01'), false);
});
