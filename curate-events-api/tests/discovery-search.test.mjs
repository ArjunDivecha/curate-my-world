/**
 * tests/discovery-search.test.mjs
 * No-network tests for the discovery search adapters: Google Events date parsing and mapping against
 * saved real SerpApi responses (tests/fixtures/discovery/), the page-extractor checks (evidence,
 * time literals, window filter, ongoing/area drops), query building, and the SerpApi budget guard.
 * Run: node --test tests/discovery-search.test.mjs
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { parseWhen, mapEvent, callAllowed, sweepDue, currentState, queryList } from '../discovery/sources/google_events.js';
import { validate, timeLiteral, evidenceOk, norm, expand } from '../discovery/extract/pageExtractor.js';
import { buildQueries } from '../discovery/extract/searchCommon.js';
import { GOOGLE_EVENTS } from '../discovery/config.js';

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
