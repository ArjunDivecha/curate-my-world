import test from 'node:test';
import assert from 'node:assert/strict';
import { icsTechPlace, localCity, localTechEvent, mergeLocalTechEvents } from '../src/utils/techLocation.js';
import { parseLumaTech, parseBerkeleyTech, TechCalendarClient } from '../src/clients/TechCalendarClient.js';

const startDate = '2026-11-21T02:00:00Z';
const event = {
  title: 'AI research from Japan',
  city: 'San Francisco',
  location: 'San Francisco, CA',
  startDate,
  eventUrl: 'https://lu.ma/example'
};
const place = { city: 'Mountain View', state: 'CA', country: 'US', venue: 'Computer History Museum' };

test('only the physical event location qualifies, including for shared city names', () => {
  assert.equal(localTechEvent(event), null);
  for (const [city, state, country] of [
    ['Dublin', 'Leinster', 'IE'],
    ['Richmond', 'VA', 'US'],
    ['Cambridge', 'CA', 'US'],
    ['Oakland', '', 'US'],
    ['Oakland', 'CA', 'CA']
  ])
    assert.equal(localCity(city, state, country), null);
  assert.equal(localCity('Dublin', 'California', 'United States'), 'Dublin');
  assert.equal(localTechEvent({ ...event, eventPlace: place }).location, 'Mountain View, CA');
  assert.equal(localTechEvent({ ...event, eventPlace: place, attendanceMode: 'online' }), null);
});
test('calendar locality is extracted from the specific physical address', () => {
  assert.equal(icsTechPlace('The Foundry, 12 Main St, Menlo Park, CA 94025, USA').city, 'Menlo Park');
  for (const loc of ['Zoom, Menlo Park, CA', 'London, UK', 'Dublin, CA, Ireland', 'San Francisco'])
    assert.equal(icsTechPlace(loc), null);
});
test('calendar mirrors merge per occurrence', () => {
  const local = { ...event, eventPlace: place };
  assert.equal(
    mergeLocalTechEvents([
      local,
      { ...local, eventUrl: 'https://luma.com/example?ref=calendar' },
      { ...local, startDate: '2026-11-22T02:00:00Z' }
    ]).length,
    2
  );
});
test('Luma requires a scheduled physical event with verified local address and a technology subject', () => {
  const item = {
    '@type': 'Event',
    name: event.title,
    url: 'https://luma.com/example',
    startDate,
    eventAttendanceMode: 'https://schema.org/MixedEventAttendanceMode',
    eventStatus: 'https://schema.org/EventScheduled',
    location: {
      name: 'Museum',
      address: { addressLocality: 'Mountain View', addressRegion: 'California', addressCountry: 'US' }
    }
  };
  const parseItems = (items) =>
    parseLumaTech(
      '<script type="application/ld+json">' +
        JSON.stringify({ '@type': 'ItemList', itemListElement: items.map((item) => ({ item })) }) +
        '</script>'
    );
  assert.equal(parseItems([item])[0].attendanceMode, 'hybrid');
  assert.deepEqual(
    parseItems([
      { ...item, name: 'Friday salsa' },
      { ...item, eventStatus: 'EventCancelled' },
      { ...item, eventAttendanceMode: 'Online' },
      { ...item, location: { name: 'SF Chapter' } }
    ]),
    []
  );
});
test('Berkeley requires a physical campus location and rejects contradictory coordinates', () => {
  const e = {
    title: 'Data Science Symposium',
    date_iso: startDate,
    url: 'https://events.berkeley.edu/datasci/event/test',
    location: 'The Gateway'
  };
  const data = [
    e,
    { ...e, location: 'Zoom' },
    { ...e, online_type: 'Online only' },
    { ...e, location_latitude: 51.5, location_longitude: -0.1 }
  ];
  assert.deepEqual(
    parseBerkeleyTech({ meta: { response_fields: ['location'] }, data }).map((x) => x.eventPlace.venue),
    ['The Gateway']
  );
});
test('failed calendar refresh expires previous listings', async () => {
  const now = Date.parse(startDate) - 48 * 3600000;
  let ok = true;
  const client = new TechCalendarClient({
    test: async () => {
      if (!ok) throw Error('offline');
      return [{ ...event, eventPlace: place }];
    }
  });
  await client.refresh(now);
  ok = false;
  await client.refresh(now + 1000);
  assert.equal(client.getEvents(now + 1000).length, 1);
  assert.equal(client.getEvents(now + 25 * 3600000).length, 0);
});
