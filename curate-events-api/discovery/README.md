# Discovery pipeline (Squirtle backend rebuild, phase 1)

Finds Bay Area events for the next 30 days from sources that already aggregate them, instead of
scraping a hand-kept list of venue pages. Phase 1 is a standalone job that writes a JSON file;
it does not touch `server.js`, `src/routes/events.js` or production.

Why these sources: see the bake-off run in
`/Users/arjundivecha/Dropbox/AAA Backup/A Working/Curate-My-World Squirtle/logs/search_bakeoff_20261206_205412/`
(Exa, Parallel and Google Events found ~2,000 events in one week that the site lacked; DoTheBay alone had ~500).

## Layout
- `run.js`            orchestrator CLI: `node discovery/run.js [--sources a,b] [--days 30] [--no-llm] [--dry-run]`
- `config.js`         categories, areas, query phrases, budgets, source priority (the only place to tune)
- `lib/`              shared helpers: `env.js` (keys), `http.js` (fetch with timeout/retry), `event.js` (shapes, validation), `text.js` (normalising, title tokens)
- `sources/<name>.js` one adapter per source
- `extract/`          LLM page extraction with page-hash cache and verbatim-evidence check
- `normalize/`        Bay Area filter, category classification, dedupe/merge, app-shape output

## Adapter contract (every file in `sources/`)
```js
export const name = 'dothebay';
// from/to are 'YYYY-MM-DD' Pacific dates, inclusive. ctx = { keys, log, cacheDir, config, llm }
export async function fetchEvents({ from, to, ctx }) {
  return { events: [/* CandidateEvent */], stats: { requests: 0, notes: [] } };
}
```
A source that cannot work at all (bad key, endpoint gone) THROWS. The orchestrator records the
failure in the run report and carries on with the other sources. Never return an empty list to
hide a failure, and never invent an event, date or time.

## CandidateEvent (see `lib/event.js`)
| field | notes |
|---|---|
| `title` | required |
| `startLocal` | required, `YYYY-MM-DDTHH:MM:00`, Pacific wall-clock. Unknown time -> `T00:00:00` with `timeKnown:false` |
| `timeKnown` | boolean |
| `endLocal` | same format or null |
| `venue`, `address`, `city` | strings, '' if unknown |
| `url` | the event's own page when known, else '' |
| `sourceUrl` | the page or API call it was read from |
| `source` | adapter name |
| `categoryHint` | the source's own category/genre text, or null |
| `description`, `imageUrl`, `price` | optional |
| `evidence` | verbatim page snippet (LLM-extracted sources only) |

Multi-day runs: emit one CandidateEvent per performance date inside the window (cap 31).

## Output
- Run directory: `<repo>/logs/discovery_run_<YYYYMMDD_HHMMSS>/` with `report.json`, `report.md`, `run.log`,
  `raw/<source>.json` (candidates per source, written as each source finishes), `events.json`.
- Latest result: `<repo>/data/discovery-events-cache.json` (atomic write), shape
  `{ generatedAt, window:{from,to}, events:[AppEvent], sources:{<name>:{candidates,valid,unique,error}} }`.
- AppEvent: `{ id, title, venue, city, location, address, source, category, startDate, endDate, eventUrl,
  externalUrl, ticketUrl, description, imageUrl, price, _foundBy:[sources], _timeKnown }` where
  `startDate` is the same naive Pacific string the existing venue-scraper events use.

## Rules carried over from the repo
- Pacific time always (`America/Los_Angeles`); Railway runs UTC.
- Events with missing or unparseable dates are dropped, never stamped "today".
- No model ID is hardcoded: resolve OpenRouter `~latest` aliases at run time, as `scripts/scrape-venues.js` does.
- Keys: `lib/env.js`. Never log a key.
- Category names come from `src/utils/categoryMapping.js` (`normalizeCategory`); do not fork the list.
- Tests: `node --test tests/discovery-*.test.mjs`, using saved fixtures in `tests/fixtures/discovery/` (no network in tests).

Bloomberg: not used by this project.
