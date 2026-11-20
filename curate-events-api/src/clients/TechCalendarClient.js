import { Agent } from 'node:https';
import fetch from 'node-fetch';
import { parse } from 'node-html-parser';
import { createLogger } from '../utils/logger.js';
import { localCity, mergeLocalTechEvents } from '../utils/techLocation.js';

const logger = createLogger('TechCalendars');
const ipv4 = new Agent({ family: 4, keepAlive: true });
const HOUR = 3600000;
const LUMA = 'https://luma.com';
const BERKELEY = 'https://events.berkeley.edu';
const cdss = 'College of Computing, Data Science, and Society';
const text = (html) =>
  parse(String(html || ''))
    .structuredText.replace(/\s+/g, ' ')
    .trim();

async function read(url) {
  const response = await fetch(url, { agent: ipv4, signal: AbortSignal.timeout(14000) });
  if (!response.ok) throw new Error('Calendar HTTP ' + response.status);
  return response;
}

// City discovery calendars can also contain nightlife, dinners and sports.
const techSubject =
  /\b(?:ai|artificial intelligence|agentic|llms?|agents?|crypto|fintech|biotech|hardware|cloud|kubernetes|mcp|mlops|tech(?:nology)?|deeptech|startups?|founders?|hackathons?|buildathons?|devops|developers?|software|open.source|robot(?:s|ics)?|computing|neocomputing|machine learning|data science|cybersecurity|semiconductors?|photonics|demo (?:day|night)|engineer(?:ing|s)?|gemini|gpt\w*)\b/i;

export function parseLumaTech(html) {
  const blocks = parse(html)
    .querySelectorAll('script[type="application/ld+json"]')
    .map((node) => JSON.parse(node.rawText));
  const list = blocks.find((block) => block['@type'] === 'ItemList');
  if (!Array.isArray(list?.itemListElement)) throw new Error('Missing Luma event list');
  return list.itemListElement.flatMap(({ item }) => {
    if (
      !item ||
      item['@type'] !== 'Event' ||
      !item.url?.startsWith(LUMA + '/') ||
      !/\/(Offline|Mixed)EventAttendanceMode$/.test(item.eventAttendanceMode) ||
      !/\/EventScheduled$/.test(item.eventStatus) ||
      !item.startDate
    )
      return [];
    const places = [].concat(item.location || []);
    const place = places.find((p) =>
      localCity(p.address?.addressLocality, p.address?.addressRegion, p.address?.addressCountry)
    );
    if (!place) return [];
    const a = place.address;
    const city = localCity(a.addressLocality, a.addressRegion, a.addressCountry);
    const org = [].concat(item.organizer || []).find((o) => o['@type'] === 'Organization');
    const subject = [item.name, item.description].filter(Boolean).join(' ');
    if (!techSubject.test(subject)) return [];
    if (
      /\b(?:running club|padel|with dj|friendsgiving|candlelight dinner)\b/i.test(item.name) &&
      !/\b(?:workshop|demo|pitch|keynote|panel)\b/i.test(subject)
    )
      return [];
    const prices = [].concat(item.offers || []);
    const knownPrices = prices
      .filter(
        (o) =>
          o.price != null &&
          o.price !== '' &&
          Number.isFinite(Number(o.price)) &&
          /^usd$/i.test(o.priceCurrency)
      )
      .map((o) => Number(o.price));
    return [
      {
        id: 'luma-' + new URL(item.url).pathname.slice(1) + '-' + Date.parse(item.startDate),
        eventUrl: item.url,
        title: item.name,
        category: 'tech',
        startDate: item.startDate,
        endDate: item.endDate,
        description: text(item.description) || org?.name || '',
        source: 'luma',
        priceRange:
          prices.length && knownPrices.length === prices.length
            ? { min: Math.min(...knownPrices), max: Math.max(...knownPrices) }
            : undefined,
        eventPlace: {
          city,
          state: 'CA',
          country: 'US',
          venue: place.name || city,
          address: [a.streetAddress !== place.name ? a.streetAddress : '', city + ', CA']
            .filter(Boolean)
            .join(', ')
        },
        attendanceMode: item.eventAttendanceMode.includes('Mixed') ? 'hybrid' : 'inPerson'
      }
    ];
  });
}

export function parseBerkeleyTech(data) {
  if (!Array.isArray(data?.data) || !data.meta?.response_fields?.includes('location'))
    throw new Error('Missing Berkeley event locations');
  return data.data.flatMap((e) => {
    if (
      e.is_canceled ||
      /online only/i.test(e.online_type) ||
      !e.url?.startsWith(BERKELEY + '/') ||
      !e.location
    )
      return [];
    const room = text(e.location);
    // Named campus buildings or coordinates within the Berkeley campus proper.
    const onCampus =
      Number(e.location_latitude) >= 37.865 &&
      Number(e.location_latitude) <= 37.879 &&
      Number(e.location_longitude) >= -122.265 &&
      Number(e.location_longitude) <= -122.245;
    const hasCoordinates = e.location_latitude != null && e.location_longitude != null;
    if (hasCoordinates && !onCampus) return [];
    if (
      /^(online|virtual|zoom)\b/i.test(room) ||
      (!onCampus &&
        !/^(?:The Gateway|Soda Hall|Cory Hall|Sutardja Dai Hall|Bakar BioEnginuity Hub|Brower Center)(?:$|,\s*(?:room\s*)?[\w -]+$)/i.test(
          room
        ))
    )
      return [];
    return [
      {
        id: 'berkeley-tech-' + e.id + '-' + e.date_ts,
        eventUrl: e.url,
        title: text(e.title),
        source: 'uc_berkeley',
        category: 'tech',
        startDate: e.date_iso,
        endDate: e.date2_iso,
        description: text(e.summary),
        attendanceMode: e.is_online ? 'hybrid' : 'inPerson',
        eventPlace: { city: 'Berkeley', state: 'CA', country: 'US', venue: room },
        priceRange: /^free$/i.test(e.cost || '') ? { min: 0, max: 0 } : undefined
      }
    ];
  });
}

const feeds = Object.fromEntries(
  ['discover/sf/tech', 'discover/sf/ai', 'ai-sf', 'sf'].map((path) => [
    path,
    async () => parseLumaTech(await (await read(LUMA + '/' + path)).text())
  ])
);
feeds.berkeley = async () =>
  parseBerkeleyTech(
    await (
      await read(
        BERKELEY +
          '/live/json/v2/events/group/' +
          encodeURIComponent(cdss) +
          '/response_fields/location,summary'
      )
    ).json()
  );

export class TechCalendarClient {
  constructor(sources = feeds) {
    this.sources = sources;
    this.cache = new Map();
    this.pending = null;
  }
  get loading() {
    return Boolean(this.pending);
  }
  start() {
    void this.refresh();
    setInterval(() => void this.refresh(), HOUR).unref();
  }
  refresh(now = Date.now()) {
    if (this.pending) return this.pending;
    this.pending = Promise.all(
      Object.entries(this.sources).map(async ([key, load]) => {
        try {
          this.cache.set(key, { events: await load(), updated: now });
        } catch (error) {
          logger.warn('Tech calendar refresh failed', { key, error: error.message });
        }
      })
    ).finally(() => {
      this.pending = null;
    });
    return this.pending;
  }
  getEvents(now = Date.now()) {
    const candidates = [];
    for (const { events, updated } of this.cache.values()) {
      if (now - updated <= 24 * HOUR)
        candidates.push(...events.filter((e) => Date.parse(e.startDate) >= now));
    }
    return mergeLocalTechEvents(candidates);
  }
}
export const techCalendarClient = new TechCalendarClient();
