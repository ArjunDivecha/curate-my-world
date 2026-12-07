/**
 * tests/discovery-feeds.test.mjs
 * Offline tests for the five discovery feed adapters (dothebay, nineteenhz, foopee, stanford, uc_berkeley).
 * Reads trimmed real responses from /Users/arjundivecha/Dropbox/AAA Backup/A Working/Curate-My-World Squirtle/curate-events-api/tests/fixtures/discovery/
 * (dothebay.json, nineteenhz.csv, foopee_by-date.html, stanford.json, uc_berkeley.json). No network, writes no files.
 * Run: node --test tests/discovery-feeds.test.mjs
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseDoTheBay, name as dtbName } from '../discovery/sources/dothebay.js';
import { parseNineteenHz, parseCsv, name as hzName } from '../discovery/sources/nineteenhz.js';
import { parseFoopeePage, inferDate, name as fpName } from '../discovery/sources/foopee.js';
import { parseStanford, name as stName } from '../discovery/sources/stanford.js';
import { parseBerkeley, name as ucName } from '../discovery/sources/uc_berkeley.js';

const fx = (f) => readFileSync(fileURLToPath(new URL(`./fixtures/discovery/${f}`, import.meta.url)), 'utf8');
const LOCAL_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00$/;
const checkShape = (events, source) => {
  for (const e of events) {
    assert.match(e.startLocal, LOCAL_RE);
    assert.ok(e.title);
    assert.equal(e.source, source);
    assert.equal(e.timeKnown, !e.startLocal.endsWith('T00:00:00'), `${e.title}: timeKnown must match T00:00:00 rule`);
  }
};

test('adapter names match the contract', () => {
  assert.deepEqual([dtbName, hzName, fpName, stName, ucName], ['dothebay', 'nineteenhz', 'foopee', 'stanford', 'uc_berkeley']);
});

test('dothebay: ongoing event emitted once with run-through note; regular events once per listed day', () => {
  const { pages } = JSON.parse(fx('dothebay.json'));
  const { events } = parseDoTheBay(pages, { from: '2026-12-09', to: '2026-12-10' });
  checkShape(events, 'dothebay');
  const holiday = events.filter((e) => e.title === 'Holidays at Filoli');
  assert.equal(holiday.length, 1);
  assert.equal(holiday[0].startLocal, '2026-12-09T16:00:00');
  assert.match(holiday[0].description, /^Runs through 2027-01-10\./);
  assert.equal(holiday[0].city, 'Woodside');
  assert.equal(holiday[0].url, 'https://dothebay.com/events/2026/11/14/holidays-at-filoli-tickets');
  const pine = events.filter((e) => e.title === 'The Pineapple Thief');
  assert.deepEqual(pine.map((e) => e.startLocal), ['2026-12-09T20:00:00', '2026-12-10T20:00:00']);
  assert.equal(pine[0].categoryHint.length > 0, true);
  assert.equal(pine[0].venue, 'August Hall');
});

test('dothebay: window filter and unusable dates', () => {
  const { pages } = JSON.parse(fx('dothebay.json'));
  assert.equal(parseDoTheBay(pages, { from: '2026-12-10', to: '2026-12-10' }).events.every((e) => e.startLocal.startsWith('2026-12-10')), true);
  const bad = [{ day: '2026-12-09', events: [{ id: 1, title: 'No date', tz_adjusted_begin_date: null }] }];
  const r = parseDoTheBay(bad, { from: '2026-12-09', to: '2026-12-09' });
  assert.equal(r.events.length, 0);
  assert.match(r.notes[0], /dropped 1/);
});

test('19hz: quoted CSV fields, serial dates, end times, city split, window', () => {
  assert.deepEqual(parseCsv('"a, b","say ""hi""",c\n"x",y,z\n'), [['a, b', 'say "hi"', 'c'], ['x', 'y', 'z']]);
  const { events } = parseNineteenHz(fx('nineteenhz.csv'), { from: '2026-12-03', to: '2026-12-31' });
  checkShape(events, 'nineteenhz');
  assert.equal(events.length, 3);
  const comma = events.find((e) => e.title.startsWith('Title, with comma'));
  assert.equal(comma.title, 'Title, with comma and "quotes"');
  assert.equal(comma.startLocal, '2026-12-04T00:00:00');
  assert.equal(comma.timeKnown, false);
  assert.equal(comma.city, 'San Francisco');
  assert.equal(comma.venue, 'Mothership Bar');
  const timed = events.find((e) => e.timeKnown);
  assert.match(timed.categoryHint, /^music: /);
  assert.ok(timed.endLocal > timed.startLocal);
  const all = parseNineteenHz(fx('nineteenhz.csv'), { from: '2026-12-01', to: '2026-12-31' }).events;
  const cat = all.find((e) => e.title.startsWith('Socksgiving'));
  assert.equal(cat.startLocal, '2026-12-02T21:00:00');
  assert.equal(cat.endLocal, '2026-12-03T02:00:00');
});

test('foopee: dates, venue/city split, show time, price, title from bands', () => {
  assert.equal(inferDate('mon', 12, 7, '2026-12-06'), '2026-12-07');
  assert.equal(inferDate('sat', 1, 9, '2026-12-06'), '2027-01-09');
  assert.equal(inferDate('mon', 12, 8, '2026-12-06'), null); // weekday mismatch
  const { events } = parseFoopeePage(fx('foopee_by-date.html'), { from: '2026-12-06', to: '2027-01-05' });
  checkShape(events, 'foopee');
  assert.equal(events.length, 6);
  const arena = events.find((e) => e.venue === 'Arena');
  assert.equal(arena.title, 'Gracie Abrams, Rachel Chinouriri');
  assert.equal(arena.startLocal, '2026-12-07T20:00:00');
  assert.equal(arena.city, 'Oakland');
  const castro = events.find((e) => e.venue === 'Castro');
  assert.equal(castro.city, 'San Francisco');
  assert.equal(castro.startLocal, '2026-12-07T20:00:00'); // 7pm/8pm -> show time
  const chapel = events.find((e) => e.venue === 'Chapel');
  assert.equal(chapel.price, '$26/$30');
  assert.equal(chapel.startLocal, '2026-12-07T20:00:00');
  const noTime = events.find((e) => e.title === 'Lazer Dim 700');
  assert.equal(noTime.timeKnown, false);
  assert.equal(noTime.startLocal, '2026-12-07T00:00:00');
  assert.equal(events.find((e) => e.venue === "Bimbo's 365 Club").startLocal, '2026-12-08T19:00:00'.replace('19', '20'));
  assert.equal(parseFoopeePage(fx('foopee_by-date.html'), { from: '2026-12-08', to: '2026-12-08' }).events.length, 1);
});

test('stanford: public-only filter, type filter, virtual drop, exhibit collapse', () => {
  const { events, notes } = parseStanford(JSON.parse(fx('stanford.json')).events, { from: '2026-12-06', to: '2027-01-05' });
  checkShape(events, 'stanford');
  assert.equal(events.length, 1, JSON.stringify(events.map((e) => e.title)));
  assert.match(events[0].title, /^The Poetic and the Photographic/);
  assert.equal(events[0].city, 'Stanford');
  assert.equal(events[0].timeKnown, true);
  assert.equal(events[0].categoryHint, 'Lecture/Presentation/Talk');
  assert.ok(notes.some((n) => n.startsWith('notPublic')));
  assert.ok(notes.some((n) => n.startsWith('skippedType')));

  // Synthetic exhibition with a daily timed instance: collapsed to one candidate (structure copied from the live API).
  const inst = (d) => ({ event_instance: { start: `${d}T11:00:00-08:00`, end: null, all_day: false } });
  const exhibit = { event: { id: 1, title: 'Test Exhibit', private: false, experience: 'inperson', location_name: 'Cantor Arts Center', address: '328 Lomita Dr', free: true, last_date: '2027-02-01', localist_url: 'https://events.stanford.edu/event/test-exhibit',
    description_text: 'Art.', filters: { event_types: [{ name: 'Exhibition' }], event_audience: [{ name: 'Everyone' }] }, geo: { city: 'Stanford' },
    event_instances: ['2026-12-07', '2026-12-08', '2026-12-09'].map(inst) } };
  const r = parseStanford([exhibit], { from: '2026-12-06', to: '2027-01-05' });
  assert.equal(r.events.length, 1);
  assert.equal(r.events[0].startLocal, '2026-12-07T11:00:00');
  assert.match(r.events[0].description, /^Runs through 2027-02-01\./);
  assert.equal(r.events[0].price, 'Free');
});

test('uc_berkeley: keeps lectures/films/performances/exhibits, drops internal and recreational items, collapses exhibits', () => {
  const { events, notes } = parseBerkeley(JSON.parse(fx('uc_berkeley.json')).data, { from: '2026-12-06', to: '2027-01-05' });
  checkShape(events, 'uc_berkeley');
  const titles = events.map((e) => e.title);
  assert.ok(titles.some((t) => /^Film Screening/.test(t)));
  assert.ok(titles.includes('Berkeley NuJazz Collective'));
  assert.ok(titles.includes('Qizhi Tang: Human Treg lineage stability'));
  assert.ok(!titles.some((t) => /^Seminar 216/.test(t)), 'internal seminar dropped');
  assert.ok(!titles.some((t) => /^Building Hours/.test(t)), 'building hours dropped');
  assert.ok(!titles.some((t) => /Basketball/.test(t)), 'sports dropped');
  const ex = events.filter((e) => /^Exhibit \|/.test(e.title));
  assert.equal(ex.length, 1);
  assert.equal(ex[0].startLocal, '2026-12-07T00:00:00');
  assert.equal(ex[0].timeKnown, false);
  assert.match(ex[0].description, /^Runs through /);
  assert.ok(events.every((e) => e.city === 'Berkeley'));
  const film = events.find((e) => /^Film Screening/.test(e.title));
  assert.equal(film.startLocal, '2026-12-09T19:00:00');
  assert.ok(notes.some((n) => n.startsWith('notWanted')));
});
