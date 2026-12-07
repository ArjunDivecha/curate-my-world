/**
 * discovery/normalize/bayArea.js
 * Decides whether a CandidateEvent is in the nine-county Bay Area, using a static map of cities and
 * towns (incorporated places plus common unincorporated names) to their county. No file or network I/O.
 * Counties come from config.BAY_AREA_COUNTIES in /Users/arjundivecha/Dropbox/AAA Backup/A Working/Curate-My-World Squirtle/curate-events-api/discovery/config.js
 *
 * inBayArea(ev) -> { ok, city, county }   (canonical city name and county when ok; '' and null when not)
 *  1. ev.city, case-insensitive, with zip codes, "CA"/"California", "USA" removed. A non-empty city that
 *     is not in the map is rejected (Sacramento, Santa Cruz): the address is NOT consulted then.
 *  2. If city is empty: look for a place name in ev.address (last comma segment first, then any
 *     whole-word mention that is not part of a street name like "Santa Clara St"), then in ev.venue.
 * Events that cannot be placed are dropped by the pipeline and counted.
 */

const PLACES = {
  'San Francisco': ['San Francisco'],
  'Alameda': ['Alameda', 'Albany', 'Berkeley', 'Dublin', 'Emeryville', 'Fremont', 'Hayward', 'Livermore', 'Newark', 'Oakland', 'Piedmont',
    'Pleasanton', 'San Leandro', 'Union City', 'Castro Valley', 'San Lorenzo', 'Sunol', 'Ashland', 'Cherryland', 'Fairview'],
  'Contra Costa': ['Antioch', 'Brentwood', 'Clayton', 'Concord', 'Danville', 'El Cerrito', 'Hercules', 'Lafayette', 'Martinez', 'Moraga',
    'Oakley', 'Orinda', 'Pinole', 'Pittsburg', 'Pleasant Hill', 'Richmond', 'San Pablo', 'San Ramon', 'Walnut Creek', 'Alamo', 'Blackhawk',
    'Crockett', 'Discovery Bay', 'El Sobrante', 'Bay Point', 'Byron', 'Rodeo', 'Kensington', 'Canyon', 'Port Costa', 'Knightsen', 'Diablo',
    'Bethel Island', 'Tassajara', 'Vine Hill', 'Pacheco', 'Clyde'],
  'Marin': ['Belvedere', 'Corte Madera', 'Fairfax', 'Larkspur', 'Mill Valley', 'Novato', 'Ross', 'San Anselmo', 'San Rafael', 'Sausalito',
    'Tiburon', 'Kentfield', 'Greenbrae', 'Point Reyes Station', 'Stinson Beach', 'Bolinas', 'Inverness', 'Marshall', 'Nicasio', 'Lagunitas',
    'Forest Knolls', 'Woodacre', 'San Geronimo', 'Tomales', 'Muir Beach', 'Dillon Beach', 'Olema', 'Sleepy Hollow', 'Strawberry',
    'Santa Venetia', 'Lucas Valley', 'Terra Linda', 'Marin City', 'Bel Marin Keys', 'Black Point', 'Point Reyes', 'Sam Taylor'],
  'Napa': ['American Canyon', 'Calistoga', 'Napa', 'St Helena', 'Yountville', 'Angwin', 'Oakville', 'Rutherford', 'Pope Valley', 'Deer Park',
    'Lake Berryessa', 'Napa Valley'],
  'San Mateo': ['Atherton', 'Belmont', 'Brisbane', 'Burlingame', 'Colma', 'Daly City', 'East Palo Alto', 'Foster City', 'Half Moon Bay',
    'Hillsborough', 'Menlo Park', 'Millbrae', 'Pacifica', 'Portola Valley', 'Redwood City', 'San Bruno', 'San Carlos', 'San Mateo',
    'South San Francisco', 'Woodside', 'El Granada', 'Moss Beach', 'Montara', 'Pescadero', 'La Honda', 'Loma Mar', 'San Gregorio',
    'Princeton', 'Redwood Shores', 'Emerald Hills', 'North Fair Oaks', 'Ladera', 'Broadmoor', 'Granada', 'Miramar'],
  'Santa Clara': ['Campbell', 'Cupertino', 'Gilroy', 'Los Altos', 'Los Altos Hills', 'Los Gatos', 'Milpitas', 'Monte Sereno', 'Morgan Hill',
    'Mountain View', 'Palo Alto', 'San Jose', 'Santa Clara', 'Saratoga', 'Sunnyvale', 'Stanford', 'Alviso', 'Mount Hamilton', 'Loma Prieta',
    'San Martin', 'Coyote', 'New Almaden', 'Holy City', 'Alum Rock', 'Burbank'],
  'Solano': ['Benicia', 'Dixon', 'Fairfield', 'Rio Vista', 'Suisun City', 'Vacaville', 'Vallejo', 'Suisun', 'Travis AFB', 'Elmira', 'Green Valley'],
  'Sonoma': ['Cloverdale', 'Cotati', 'Healdsburg', 'Petaluma', 'Rohnert Park', 'Santa Rosa', 'Sebastopol', 'Sonoma', 'Windsor', 'Bodega Bay',
    'Bodega', 'Forestville', 'Glen Ellen', 'Guerneville', 'Kenwood', 'Occidental', 'Penngrove', 'Geyserville', 'Graton', 'Jenner',
    'Monte Rio', 'Valley Ford', 'Rio Nido', 'Cazadero', 'Annapolis', 'Boyes Hot Springs', 'El Verano', 'Agua Caliente', 'Fulton',
    'Larkfield-Wikiup', 'Duncans Mills', 'Bloomfield', 'Camp Meeker', 'Santa Rosa'],
};

// Alternate spellings / neighbourhood names that people put in a city field. Exact-match only.
const ALIASES = {
  'SF': 'San Francisco', 'S F': 'San Francisco', 'San Fransisco': 'San Francisco', 'San Francisco Bay Area': 'San Francisco',
  'Soma': 'San Francisco', 'South Of Market': 'San Francisco', 'Mission District': 'San Francisco', 'The Mission': 'San Francisco',
  'Castro': 'San Francisco', 'The Castro': 'San Francisco', 'Hayes Valley': 'San Francisco', 'North Beach': 'San Francisco',
  'Tenderloin': 'San Francisco', 'Nob Hill': 'San Francisco', 'Haight Ashbury': 'San Francisco', 'Richmond District': 'San Francisco',
  'Sunset District': 'San Francisco', 'Bayview': 'San Francisco', 'Dogpatch': 'San Francisco', 'Potrero Hill': 'San Francisco',
  'Fillmore': 'San Francisco', 'Japantown': 'San Francisco', 'Marina District': 'San Francisco', 'Noe Valley': 'San Francisco',
  'Presidio': 'San Francisco', 'The Presidio': 'San Francisco', 'Treasure Island': 'San Francisco', 'Financial District': 'San Francisco',
  'Mount View': 'Mountain View', 'Mtn View': 'Mountain View', 'So San Francisco': 'South San Francisco', 'South SF': 'South San Francisco',
  'Saint Helena': 'St Helena', 'Los Gatos Saratoga': 'Los Gatos', 'East Palo Alto': 'East Palo Alto', 'Pt Reyes Station': 'Point Reyes Station',
  'Pt Reyes': 'Point Reyes Station', 'Jack London Square': 'Oakland', 'Downtown Oakland': 'Oakland', 'West Oakland': 'Oakland',
  'North Berkeley': 'Berkeley', 'Downtown Berkeley': 'Berkeley', 'Downtown San Jose': 'San Jose', 'Downtown Palo Alto': 'Palo Alto',
};

const STREET_WORDS = new Set('st street ave avenue blvd boulevard rd road dr drive way ln lane pkwy parkway ct court pl place hwy highway cir circle ter terrace sq square plz plaza expy expressway'.split(' '));

/** Lowercase, strip zip/state/country, fold St/Saint, Mt/Mount, So/South. */
export function normPlace(s) {
  let t = String(s || '').toLowerCase().replace(/\./g, '').replace(/&/g, ' and ');
  t = t.replace(/\b\d{5}(-\d{4})?\b/g, ' ').replace(/\b(usa|us|united states( of america)?)\b/g, ' ');
  t = t.replace(/[,\s]+(ca|calif|california)\b/g, ' ').replace(/^\s*(ca|calif|california)\s*$/, ' ');
  t = t.replace(/[^a-z0-9\- ]/g, ' ').replace(/\s+/g, ' ').trim();
  return t.split(' ').map((w) => (w === 'saint' ? 'st' : w === 'mt' ? 'mount' : w === 'so' ? 'south' : w === 's' ? 'south' : w)).join(' ');
}

const MAP = new Map();   // normalised name -> { city, county }
for (const [county, list] of Object.entries(PLACES)) {
  for (const city of list) { const k = normPlace(city); if (!MAP.has(k)) MAP.set(k, { city, county }); }
}
for (const [alias, canon] of Object.entries(ALIASES)) {
  const hit = MAP.get(normPlace(canon));
  if (!hit) throw new Error(`bayArea alias target missing: ${canon}`);
  MAP.set(normPlace(alias), hit);
}
// "S San Francisco" folds to "south san francisco" via normPlace, so it needs no entry.

const NAMES_BY_LENGTH = [...MAP.keys()].sort((a, b) => b.length - a.length);

const place = (hit) => ({ ok: true, city: hit.city, county: hit.county });
const NO = { ok: false, city: '', county: null };

/** Find a known place name inside free text (address or venue). Longest match wins; street-name uses are ignored. */
function findIn(text, { lastSegmentFirst = false } = {}) {
  if (!text) return null;
  if (lastSegmentFirst) {
    const segs = String(text).split(',').map((x) => x.trim()).filter(Boolean);
    for (let i = segs.length - 1; i >= 1; i--) {
      const hit = MAP.get(normPlace(segs[i]));
      if (hit) return hit;
    }
  }
  const t = ` ${normPlace(text)} `;
  for (const name of NAMES_BY_LENGTH) {
    let from = 0;
    for (;;) {
      const i = t.indexOf(` ${name} `, from);
      if (i < 0) break;
      const after = t.slice(i + name.length + 2).split(' ')[0];
      if (!STREET_WORDS.has(after)) return MAP.get(name);
      from = i + 1;
    }
  }
  return null;
}

export function inBayArea(ev) {
  const cityRaw = String(ev?.city || '').trim();
  if (normPlace(cityRaw)) {
    const hit = MAP.get(normPlace(cityRaw));
    if (hit) return place(hit);
    return NO;
  }
  const hit = findIn(ev?.address, { lastSegmentFirst: true }) || findIn(ev?.venue);
  return hit ? place(hit) : NO;
}

export const KNOWN_PLACE_COUNT = MAP.size;
