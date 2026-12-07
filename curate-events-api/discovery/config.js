/**
 * discovery/config.js
 * Every tunable for the discovery pipeline lives here. No file I/O.
 * Numbers marked "measured" come from the 2026-12-06 bake-off:
 * /Users/arjundivecha/Dropbox/AAA Backup/A Working/Curate-My-World Squirtle/logs/search_bakeoff_20261206_205412/
 */
export const WINDOW_DAYS = 30;

// Order = which source's fields win when the same event is found more than once.
export const SOURCES = ['ticketmaster', 'dothebay', 'google_events', 'stanford', 'uc_berkeley', 'nineteenhz', 'foopee', 'registry', 'exa', 'parallel'];

// The 12 app categories (must stay in step with src/utils/categoryMapping.js) and the
// natural-language subject used for web search.
export const CATEGORIES = {
  music: 'live music concerts and club shows',
  theatre: 'plays and musicals on stage',
  comedy: 'stand-up comedy and improv shows',
  movies: 'repertory film screenings, film festivals and special movie events',
  art: 'art gallery opening receptions, artist talks and museum events',
  food: 'food and drink events such as tastings, pop-up dinners and food festivals',
  tech: 'tech meetups, AI talks, hackathons and startup events',
  lectures: 'author readings, public lectures and talks',
  kids: "family and children's events",
  desi: 'Indian and South Asian cultural events, concerts and dance performances',
  dance: 'dance performances including ballet and contemporary dance',
  lgbtq: 'LGBTQ and queer events, drag shows and parties',
};

// Web search (Exa, Parallel): one query per category x area x date window.
export const SEARCH = {
  areas: {
    sf: 'San Francisco',
    eastbay: 'Oakland, Berkeley or elsewhere in the East Bay',
    south: 'San Jose, the Peninsula or Silicon Valley',
    north: 'Marin, Sonoma or Napa',
  },
  // [first day offset, last day offset] from today. One query per week, so later weeks are
  // covered as well as the first (the 2026-12-06 run had 7,311 events in week one and 1,663
  // in week four when weeks three and four shared a query). Windows past --days are skipped.
  windows: [[0, 6], [7, 13], [14, 20], [21, 29]],
  // Search is a way to FIND listing pages, not the nightly feed. It runs at most this often;
  // between sweeps the registry adapter re-reads the listing pages already known.
  minDaysBetweenSweeps: 6,
  resultsPerQuery: 20,      // measured: Exa $0.017, Parallel $0.011-0.015 per 20-result search
  maxCharsPerPage: 12000,
  concurrency: 2,           // overnight job: stay well inside rate limits
};

// Google Events through SerpApi. Measured: paging and date filters return identical results,
// a search that returns nothing is not charged, each city or phrase returns ~25-30 fresh
// events reaching about two weeks ahead. So spend on query variety, once a week.
export const GOOGLE_EVENTS = {
  monthlyCap: 950,          // plan is 1,000 searches a month; never exceed this
  minDaysBetweenSweeps: 6,
  secondsBetweenCalls: 20,  // plan limit is 200 searches an hour
  cities: ['San Francisco', 'Oakland', 'Berkeley', 'San Jose', 'Palo Alto', 'Walnut Creek', 'San Rafael', 'Santa Rosa', 'Fremont', 'Mountain View', 'Napa', 'San Mateo'],
  // 19 phrases x 12 cities = 228 searches a sweep. Weighted to where Google was strongest
  // (kids, art, music, theatre). Film and lectures returned almost nothing, so they are left out.
  phrases: ['concerts', 'live music', 'jazz concerts', 'classical concerts', 'dj night', 'theater', 'musicals', 'comedy shows',
    'art events', 'art exhibitions', 'museum events', 'kids events', 'family events', 'food events', 'wine tasting',
    'tech events', 'dance performances', 'drag shows', 'indian events'],
};

// LLM page extraction.
export const EXTRACT = { concurrency: 8, maxEventsPerPage: 80 };

// Nine-county Bay Area. An event is kept only if its city is in this list.
export const BAY_AREA_COUNTIES = ['San Francisco', 'Alameda', 'Contra Costa', 'Marin', 'Napa', 'San Mateo', 'Santa Clara', 'Solano', 'Sonoma'];

// ---- Trust: "all the good things", not everything (Arjun, 2026-12-07) -------------------
// Structured sources whose events are shown without further corroboration.
export const TRUSTED_SOURCES = ['ticketmaster', 'dothebay', 'google_events', 'stanford', 'uc_berkeley', 'nineteenhz', 'foopee'];

// Events read off web pages (registry, exa, parallel) carry the page's domain. Each domain has a
// trust level in the registry file: 'trusted' (shown), 'standard' (shown only when a second
// independent domain or a trusted source lists the same event), 'blocked' (ignored entirely).
// A domain missing from the registry is 'standard'.
export const REGISTRY = {
  // <repo root>/data/discovery-source-registry.json  (curated, kept in git)
  file: 'data/discovery-source-registry.json',
  minIndependentDomains: 2,
  maxPagesPerDomain: 12,     // listing pages re-read per trusted domain per run
  fetchConcurrency: 4,
};

// Routine recurring listings (farmers' markets, storytimes, happy hours, karaoke, trivia, open
// mics, drop-in classes, generic tours, weekly meetups) are real but are not what the app is
// for. They are held back unless a category is listed here.
export const ROUTINE = { showInCategories: [] };

// Ordinary multiplex showtimes are covered by the existing movie feed; drop them here.
export const MULTIPLEX_VENUE = /\b(amc|cinemark|century|regal|cin[eé]polis|cinelux|cinemawest|boulevard 14)\b/i;

// Event store: events are remembered between runs, so a listing that a search misses one
// night does not vanish. An event is shown while it was last seen within this many days.
export const STORE = { file: 'data/discovery-event-store.json', keepSeenWithinDays: 8 };
