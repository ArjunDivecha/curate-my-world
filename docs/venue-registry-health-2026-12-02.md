# Venue registry health: where we are (2026-12-02)

## The short version

About a quarter of the venue registry has been producing nothing, and the scraper could not tell. Of the 434 enabled venues, 133 have a `calendar_url` that no longer works, mostly pages that now return "page not found". The nightly scrape still recorded them as successes, because Jina Reader answers "OK" even when the venue's own page is gone, and the extraction model then finds no events in the error page. We have a fix for the scraper (committed locally, not pushed) and a spreadsheet of proposed replacement URLs waiting for Arjun's review. Nothing in `data/venue-registry.json` has changed yet.

## How we found it

Firecrawl Local, an open-source page fetcher that runs on the Mac with no keys or credits, was installed to see whether it could replace Jina. It fetched every enabled venue's calendar page in 92 seconds and, unlike Jina, reported each site's real HTTP status. That is what surfaced the dead pages. Against Jina on a sample of 20 venues it was usually faster and pulled about the same number of event dates, but it is turned away by more bot walls, so it is not a drop-in replacement for production. Its value here is as a free health check of the registry.

The health check sorted the 434 venues into 279 working, 115 "page not found", 22 behind bot walls, 17 returning almost no text and one server error. A few of the 115 are false alarms: sites such as SFJAZZ and Zellerbach send an error code to a plain fetcher but show the calendar to a browser, which Jina uses. The true count of dead pages is roughly 100 to 110.

The local copy of the event cache (`data/venue-events-cache.json`) is from February, so it could not confirm what production sees today; the live cache is in Postgres on Railway and the Railway CLI needs an interactive login. In the February copy, 101 of the 115 not-found venues already had zero events. Ten had events then and have since moved their calendar pages, including Fox Theatre Oakland, the Independent, Cafe Du Nord, Neck of the Woods and Napa Valley Vintners.

Many dead URLs are the venue's domain with `/events` appended, which suggests the registry was partly built by guessing the path.

## What changed in the code

Commit `6737b70` on `main` (local only, one commit ahead of `origin/main`) changes `curate-events-api/scripts/scrape-venues.js`. Jina reports the target page's status only in a header line ("Warning: Target URL returned error 404"), and the scraper now reads it. A 404 or 410 now fails the venue with a non-retryable `TARGET_NOT_FOUND` error instead of passing the error page to the extraction model. The existing error path keeps the venue's previously scraped events, so nothing is wiped. The check reads only Jina's header block, so an article that happens to contain that phrase does not trigger it. It was tested against live Jina responses for a dead page and two working ones.

**Do not push this commit on its own.** Until the registry is repaired, about 100 venues will fail every night, and the daily retry pass will keep `latestRunStatus` red, the same effect the four quarantined venues had in July. Push it together with the registry changes.

## The repair proposals

For each of the 133 broken venues, a repair pass mapped the venue's site with Firecrawl Local, tried the pages that look like calendars, and scored them on event dates. The first version scored archive pages highly (it picked Cafe Du Nord's past shows and a 2016 article), so it now skips past and archive pages and pages dominated by earlier years. The results are in a review spreadsheet with four groups:

- **60 proposed fixes** on the venue's own site. 25 are high confidence: a real calendar page with plenty of dates, such as Roxie, Rickshaw Stop, The Chapel, ODC, La Peña, Fairyland, Cafe Du Nord and Bottom of the Hill. 13 more point at a homepage that itself lists the events, which is normal for music venues such as The Independent, The Freight, Fox Theater and The Castro. The remaining 22 are weaker and need a look.
- **25 rows pointing at the wrong site.** The registry entry points at a ticket reseller, listings site or media site instead of the venue (Zellerbach on a reseller, Roxie on a movie news site). Searching those sites produced junk, so these have no proposal; they need the venue's real domain, or quarantine. The list of such domains was made by hand, so this group is a judgment rather than a test.
- **48 with no calendar found.** Candidates for quarantine (`enabled: false` with `disabled_reason`). Some, such as Leela Improv and El Rio, probably load their calendars in an embedded widget the pass cannot see, so they deserve a manual look first.
- **22 behind bot walls**, listed for reference and not repaired. Some may still work through Jina or the site-specific parsers.

## What is waiting on a decision

1. Arjun marks the decision column in the review spreadsheet (approve, reject, edit or quarantine).
2. The approved rows are applied to `data/venue-registry.json`, which this repo's rules say not to modify without permission, and the chosen venues are quarantined.
3. The registry change and commit `6737b70` are pushed together.
4. After the next nightly run, check that the repaired venues return events and that the failures that remain are the ones expected.

Two smaller follow-ups are worth considering. The February cache shows 90 venues whose pages load fine but yielded zero events, a separate extraction problem this work did not touch. And the health check could run on a schedule so dead pages surface within days instead of months.

## Files

- Review spreadsheet: `/Users/arjundivecha/Dropbox/AAA Backup/A Working/Curate-My-World Squirtle/logs/registry_repair_20261202_172047/venue_url_repairs_REVIEW.xlsx`
- Repair proposals, with every candidate page tried: `/Users/arjundivecha/Dropbox/AAA Backup/A Working/Curate-My-World Squirtle/logs/registry_repair_20261202_172047/proposals.jsonl`
- Health check of every venue: `/Users/arjundivecha/Dropbox/AAA Backup/A Working/Curate-My-World Squirtle/logs/registry_health_20261202_165231/results.jsonl` and `summary.json`
- Scraper change: `/Users/arjundivecha/Dropbox/AAA Backup/A Working/Curate-My-World Squirtle/curate-events-api/scripts/scrape-venues.js` (commit `6737b70`)
- Scripts, currently outside the repo in durable scratch:
  - `/Users/arjundivecha/Dropbox/AAA Backup/Temp/firecrawl-local-test/squirtle_registry_health.py` (health check)
  - `/Users/arjundivecha/Dropbox/AAA Backup/Temp/firecrawl-local-test/squirtle_registry_repair.py` (repair proposals)
  - `/Users/arjundivecha/Dropbox/AAA Backup/Temp/firecrawl-local-test/squirtle_repair_review_sheet.py` (review spreadsheet)
  - `/Users/arjundivecha/Dropbox/AAA Backup/Temp/firecrawl-local-test/squirtle_fetch_compare.py` (Firecrawl Local vs Jina sample)

The `logs/` folder is gitignored, so the spreadsheet and results live only in Dropbox. Firecrawl Local is installed at `~/.cargo/bin/firecrawl-local` (version 0.1.1); rerunning the health check takes about a minute and a half and costs nothing: `python3 -I "/Users/arjundivecha/Dropbox/AAA Backup/Temp/firecrawl-local-test/squirtle_registry_health.py"`.
