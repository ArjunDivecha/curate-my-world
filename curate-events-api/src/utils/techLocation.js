// Incorporated cities of the nine Bay Area counties, plus commonly published campus
// and unincorporated localities. Matching is exact, including state and country.
const cities = new Map(
  [
    'Alameda|Albany|American Canyon|Antioch|Atherton|Belmont|Belvedere|Benicia',
    'Berkeley|Brentwood|Brisbane|Burlingame|Calistoga|Campbell|Clayton|Cloverdale',
    'Colma|Concord|Corte Madera|Cotati|Cupertino|Daly City|Danville|Dixon',
    'Dublin|East Palo Alto|El Cerrito|Emeryville|Fairfax|Fairfield|Foster City|Fremont',
    'Gilroy|Half Moon Bay|Hayward|Healdsburg|Hercules|Hillsborough|Lafayette|Larkspur',
    'Livermore|Los Altos|Los Altos Hills|Los Gatos|Martinez|Menlo Park|Mill Valley|Millbrae',
    'Milpitas|Monte Sereno|Moraga|Morgan Hill|Mountain View|Napa|Newark|Novato',
    'Oakland|Oakley|Orinda|Pacifica|Palo Alto|Petaluma|Piedmont|Pinole',
    'Pittsburg|Pleasant Hill|Pleasanton|Portola Valley|Redwood City|Richmond|Rio Vista|Rohnert Park',
    'Ross|San Anselmo|San Bruno|San Carlos|San Francisco|San Jose|San Leandro|San Mateo',
    'San Pablo|San Rafael|San Ramon|Santa Clara|Santa Rosa|Saratoga|Sausalito|Sebastopol',
    'Sonoma|South San Francisco|St. Helena|Suisun City|Sunnyvale|Tiburon|Union City|Vacaville',
    'Vallejo|Walnut Creek|Windsor|Woodside|Yountville|Stanford|Castro Valley|Kensington',
    'Marin City|Moffett Field|Port Costa|Point Reyes Station|San Lorenzo|Alamo|El Sobrante'
  ]
    .join('|')
    .split('|')
    .map((city) => [city.toLowerCase(), city])
);

export function localCity(city, state, country) {
  if (
    !/^(ca|california)$/i.test(String(state || '').trim()) ||
    !/^(us|usa|united states(?: of america)?)$/i.test(String(country || '').trim())
  )
    return null;
  return (
    cities.get(
      String(city || '')
        .normalize('NFD')
        .replace(/\p{M}/gu, '')
        .trim()
        .toLowerCase()
    ) || null
  );
}

// A complete VEVENT LOCATION may identify California by state abbreviation;
// a feed's timezone, organiser address or default city cannot establish locality.
export function icsTechPlace(location) {
  if (!location || /online|virtual|zoom|https?:/i.test(location)) return null;
  const parts = String(location)
    .split(',')
    .map((s) => s.trim());
  const stateIndex = parts.findIndex((s) => /^(CA|California)(?:\s+\d{5}(?:-\d{4})?)?$/i.test(s));
  if (stateIndex < 1 || parts.length > stateIndex + 2) return null;
  const country = parts[stateIndex + 1] || 'US';
  const city = localCity(parts[stateIndex - 1], 'California', country);
  return city
    ? {
        city,
        state: 'CA',
        country: 'US',
        address: location,
        venue: parts.slice(0, stateIndex - 1).join(', ') || city
      }
    : null;
}

export function localTechEvent(event) {
  const p = event.eventPlace;
  const city = p && localCity(p.city, p.state, p.country);
  if (
    !city ||
    event.attendanceMode === 'online' ||
    !event.title ||
    !Number.isFinite(Date.parse(event.startDate)) ||
    !event.eventUrl
  )
    return null;
  if (/^(?:online|virtual|zoom|livestream)(?: only| event| venue)?$/i.test(String(p.venue || '').trim()))
    return null;
  if (
    event.attendanceMode !== 'hybrid' &&
    /\b(?:online[- ]only|virtual[- ]only|webinar)\b/i.test(event.title)
  )
    return null;
  let link;
  try {
    link = new URL(event.eventUrl);
  } catch {
    return null;
  }
  if (!/^https?:$/.test(link.protocol) || link.pathname === '/') return null;
  return {
    ...event,
    city,
    location: city + ', CA',
    address: p.address || city + ', CA',
    venue: p.venue || city,
    attendanceMode: event.attendanceMode || 'inPerson'
  };
}

export function mergeLocalTechEvents(candidates) {
  const items = new Map();
  for (const candidate of candidates) {
    const event = localTechEvent(candidate);
    if (!event) continue;
    const url = new URL(event.eventUrl);
    const host = url.hostname
      .toLowerCase()
      .replace(/^www\./, '')
      .replace(/^lu\.ma$/, 'luma.com');
    const key =
      host +
      url.pathname.replace(/\/$/, '') +
      (host === 'luma.com' ? '' : url.search) +
      '|' +
      Date.parse(event.startDate);
    items.set(key, event);
  }
  return [...items.values()].sort((a, b) => Date.parse(a.startDate) - Date.parse(b.startDate));
}
