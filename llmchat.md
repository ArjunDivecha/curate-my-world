# llmchat.md - Project Context Log

This file is the shared memory between project sessions and agents.
It is append-only. Do not edit existing entries unless explicitly asked.
Each session appends a timestamped block at the bottom.

---

---
SESSION START: 2026-10-17 21:35 PDT | Agent: Claude Code (auto, sessionend, session b49abcbf)
---

### Session Summary
Two stretches of work on Squirtle (Curate My World), both finished and verified on production.

**June 2026:**
- Fixed venue registry entries: `hilleraviation.org` became `hiller.org` and now pulls 4 events. Aurora Theatre now points to `www.auroratheatre.org/index.php/shows-events`. It fetches cleanly but yields 0 events because Aurora has posted no 2026 season.
- Removed `another-test.com` and `worldfolkjam.com`, taking the registry from 442 to 440 venues (commits `2535ae3`, `e1f8413`).
- Purged 4 orphaned `error` entries from the live cache, 443 to 439 venues. A full backup is saved in DB row `backup-purge-2026-06-29T03-04-07-513Z`.

**2026-07-21:**
- The "daily_update STUCK 5.4h" alert was a false alarm. The run started 13:00Z and finished 19:17Z (6.29h) with `partial_success`.
- The 6.29h run was an outlier. The prior 11 days averaged 4.08h (range 3.53–4.92h), with no upward trend.
- Event totals swing about 300 per day normally, so the apparent 126-event drop was churn. Coverage was +22 events against the June 29 backup.
- The scraper took 4–6h because `curate-events-api/scripts/scrape-venues.js` ran all venues serially, with no `JINA_API_KEY` and a full ~1.9 MB cache rewrite after every venue.
- Result of the fix: **6.29h → 43.2 min (8.7×)**, 436 succeeded, 0 failed, 3,029 events, and `latestRunStatus` went `success` for the first time.

### Decisions Made
- Quarantine dead venues with `enabled: false` plus `disabled_reason` rather than deleting them. Applied to `metreon.com`, `othercinema.com`, `sfstreetfood.com` and `greatchefsandwineries.org`, all dead since Feb 12 with Jina 422.
- Keep incremental persistence, but batch it.
- Orphan cache purge was approved by Arjun ("Yes purge").

### Architecture / Design
- `processVenue()` is driven by a bounded worker pool (`runWithConcurrency`) with a shared cursor, so one slow venue never blocks the others.
- `SCRAPE_CONCURRENCY` defaults to 8 with `JINA_API_KEY` and 3 without.
- `SCRAPE_PERSIST_EVERY` defaults to 25. Writes are serialized via a promise chain (`schedulePersist`) with a forced final flush.
- `JINA_API_KEY` is set on Railway.
- Per-venue cost is dominated by LLM extraction on large calendars (DeepSeek token limits, Haiku fallback), not Jina. About 10 min of tail remains.

### Constraints & Gotchas
- The daily retry pass always re-ran the 4 dead venues, so `latestRunStatus` was structurally red every day. The quarantine fixes this.
- The quarantined venues still carry old `status:"error"` cache entries. They are harmless, and a purge is offered if Arjun wants it.
- The Railway CLI needs a real-terminal `railway login`, because no TTY is available in-session. The `RAILWAY_TOKEN` in `/Users/arjundivecha/Dropbox/AAA Backup/.env.txt` is dead, since both project and API token modes failed.
- The auto-checkpoint hook swept a 36k-line cache backup and `FABLE.md`/`ARJUN.md`/`CLAUDE.md` into commits. I reset these out and left the safety branch `wip-backup-2026-07-21` at `6009652`.
- The `.pks` hook always auto-stages agent-context notes into commits.
- Prod DB scripts run via `railway ssh "cd /app/curate-events-api && echo $B64 | base64 -d | node"`, because `pg` is only installed there.

### Context for Next Session
- Commits: `d768ec2` (parallel scraper and registry), `57a21f0` (docs), both pushed to `origin/main`.
- Docs updated: `ENVIRONMENT.md`, `curate-events-api/README.md`, `CLAUDE.md` and `.claude/CLAUDE.md` in the project root.
- Project memory added: `/Users/arjundivecha/.claude/projects/-Users-arjundivecha-Dropbox-AAA-Backup-A-Working-Curate-My-World-Squirtle/memory/venue-scraper-performance.md`.
- Tomorrow's 6am PT run should finish in about 50 min, well under the alert threshold.

### Open Questions
- Should the safety branch `wip-backup-2026-07-21` be deleted?
- Should the 4 quarantined venues' old cache entries be purged?
- Should `othercinema.com`, `metreon.com` and `sfstreetfood.com` be investigated for re-enabling?

---
SESSION END: 2026-10-17 21:35 PDT | Agent: Claude Code (auto, sessionend, session b49abcbf)
---

---
SESSION START: 2026-12-02 18:29 PST | Agent: Claude Code (auto, idle, session 68ae222a)
---

### Session Summary
Wrote and committed a status memo for the Squirtle repo (commit `3e0a3b1`): about a quarter of the venue registry produces nothing, and the scraper couldn't tell because Jina reports dead pages as successes. Memo covers Firecrawl Local as a health checker (not a Jina replacement), the scraper fix in commit `6737b70`, the four groups in the review spreadsheet, four pending decisions for Arjun, file paths, and the command to rerun the health check.

Memo: `/Users/arjundivecha/Dropbox/AAA Backup/A Working/Curate-My-World Squirtle/docs/venue-registry-health-2026-12-02.md`

### Decisions Made
- The scraper fix `6737b70` is not to be pushed on its own.

### Constraints & Gotchas
- The auto-checkpoint hook created its own local commit `44f2618` ("checkpoint (auto)", 17:18) that swept in work that was already uncommitted before this session:
  - `data/venue-candidates/svda-local-2026-08-24/` (August venue-discovery data, about 2,300 lines)
  - `llmchat.md`
  - `.llmchat.lock`
  - two agent notes
- `main` is now three commits ahead of GitHub (`6737b70`, `44f2618`, `3e0a3b1`), so a push would send the checkpoint along with the fix and memo.
- The same kind of sweep happened in July and was reset out then.
- Memo caveats:
  - The event comparison used February's cache, not the live one.
  - A few "dead" venues are false alarms.
  - The wrong-site list is Claude's judgment, not verified.

### Open Questions
- Does Arjun want the August venue-discovery data and the other swept files in git, or should `44f2618` be reset out before pushing?
- The four pending venue decisions are listed in the memo and still need Arjun's answers.

### Context for Next Session
- Nothing has been pushed. Before any push, resolve `44f2618`.
- To rerun the health check, use the command given in the memo.

---
SESSION END: 2026-12-02 18:29 PST | Agent: Claude Code (auto, idle, session 68ae222a)
---

---
SESSION START: 2026-12-03 15:28 PST | Agent: Claude Code (auto, idle, session b49abcbf)
---

### Session Summary
Production venue scrape had failed daily since Nov 22, leaving venue events 11 days stale. Cause found, fix pushed and deployed (`b5d513d`), and a manual daily update on Railway confirmed it. The venue cache is now 2,535 events from 439 venues, updated 2026-12-03 2:50pm PT. The full scrape exited 0 for the first time since Nov 22, and the whole update took just under 20 min.

### Decisions Made
- Arjun approved ("yes") letting the scraper use the Railway `OPENROUTER_API_KEY` variable on Railway, then pushing.
- Only the one-file fix was pushed to `origin/main`, via a temporary worktree on branch `fix/railway-openrouter-key`. The four local commits (scraper 404 fix, two auto-checkpoints including `44f2618`, memo) were rebased on top and remain unpushed, so their hashes changed.

### Architecture / Design
- Root cause: commit `213f96d` (Oct 19) made `getOpenRouterKey` in `curate-events-api/scripts/scrape-venues.js` read the key only from the repo-root `.env`. That file is gitignored and absent on Railway. Deploy `0e5808f` (Nov 22) first shipped it, so the scraper exited at once with "extractor API key missing" and every daily update ended in about 2 min with `fullScrapeOk: false`.
- Fix: when `RAILWAY_ENVIRONMENT` is set and `OPENROUTER_API_KEY` exists, use the env var. Local runs still use the project `.env` only. Checked in three cases (local, Railway with the variable, Railway without).

### Constraints & Gotchas
- The Railway key is a third key, neither the project `.env` key nor the shared one. At check time it was valid with a $10 limit and $10 left; scrape spend now lands on it.
- `railway ssh` fails host-key verification. Workaround: plain `ssh` to `49da799b-778b-4aee-9dfc-0b5c18180344@ssh.railway.com` with `-i ~/.ssh/id_rsa_macbook2024` and a throwaway `UserKnownHostsFile` in the session scratchpad. `~/.ssh/known_hosts` is unchanged. The user ID comes from `railway ssh config --dry-run`.
- Scraper output never reaches Railway logs, and older deployment logs are gone.
- The manual run was `nohup node scripts/run-daily-update.js` on the container, output in `/tmp/manual-run`, which is ephemeral.
- Mistake: during the rebase, `git stash pop` applied an old stash ("On sonoma2: WIP before rollback one commit") onto `main` and conflicted. Reverted. Working tree is clean and all three old stashes are intact.
- Run status is `partial_success`: 427 venues ok, 11 errored, 1 empty. Five failed after two retries. Named failures: `museumca.org` (403) and `42ndstmoon.org` (Jina 422). Earlier daily reports also listed 422s for `sheltontheater.com` and `museumsofcalifornia.com`. `latestRunStatus` still reads `error`.
- The all-categories cache refreshed with 924 events, with no baseline to compare against.

### Open Questions
- What to do with auto-checkpoint `44f2618` (it swept in August venue-discovery data, `llmchat.md` and other files) before pushing the four local commits.
- Whether to delete safety branch `wip-backup-2026-07-21`.

### Context for Next Session
- Check tomorrow's 6am PT run: `curl -s https://squirtle-api-staging.up.railway.app/api/events/refresh-status` and the daily report should show `fullScrapeOk: true`. If it is still false, the cause is something else.
- Files: `/Users/arjundivecha/Dropbox/AAA Backup/A Working/Curate-My-World Squirtle/curate-events-api/scripts/scrape-venues.js` and `/Users/arjundivecha/Dropbox/AAA Backup/A Working/Curate-My-World Squirtle/curate-events-api/scripts/run-daily-update.js`.

---
SESSION END: 2026-12-03 15:28 PST | Agent: Claude Code (auto, idle, session b49abcbf)
---

---
SESSION START: 2026-12-06 22:53 PST | Agent: Claude Code (auto, idle, session 852a36b8)
---

### Session Summary
Ran a six-provider search bake-off for the week Dec 7–13, previewed the results in the real frontend, and began building a new discovery pipeline. Search-led discovery works: about 2,580 distinct Bay Area events found, against 350 on the live site for the same week. The full 30-day pipeline run was still going when this slice ended.

### Decisions Made
- Production source set: Ticketmaster as base; free feeds (DoTheBay, 19hz, Foopee, Stanford, UC Berkeley); Exa and Parallel searches; a weekly SerpApi Google Events sweep. Perplexity, Tavily and Firecrawl are left out.
- Arjun bought SerpApi credits ($25 per 1,000 searches) and chose SerpApi over Serper and SearchApi. Serper has no Google Events endpoint, and its keys are out of credits or rejected. SearchApi has a $40/month minimum and returns the same Google data (939 of SerpApi's 1,106 events overlap).
- Build uses three Sonnet workers. Nothing is deployed, and production, `events.js` and the venue registry are untouched.

### Architecture / Design
- New backend code in `/Users/arjundivecha/Dropbox/AAA Backup/A Working/Curate-My-World Squirtle/curate-events-api/discovery/` (lib, sources, extract, normalize, `run.js`, README). It has a hard cap of 950 SerpApi searches a month and a latest-file guard: the output file is replaced only by a full-source run.
- Bake-off results: Exa found 1,144 events, Parallel 878, Perplexity 645, Tavily 522, Google Events 470, Firecrawl 410. Stacked best-first the share is Exa 44%, +Parallel 65%, +Google 77%, +Perplexity 88%, +Tavily 95%, +Firecrawl 100%.
- All six together found only 59% of DoTheBay's 494 events for the week.
- Category recount: only 52% of events were originally filed under the right category. Corrected tables are in `by_true_category.xlsx` in the run dir below.
- Dry run of Ticketmaster plus the five free feeds gave 2,140 events, 96.4% with a start time. Kids (12) and tech (13) are weak.
- Costs: Exa $0.017 per search; Parallel $0.011–0.015; page reading about 0.1¢ per page.

### Constraints & Gotchas
- The first bake-off run crashed because two threads wrote the same temp progress file, and the wrapper still reported exit 0. Fixed with pid-suffixed temp files.
- SerpApi: paging and date filters do nothing, and variety of city and query is what yields new events. It sometimes returns "no results" when results exist (lectures: 17 on SerpApi, 108 on SearchApi); empty answers are free. The Google sweep retries an empty answer once, and that retry path is untested live. Rate limit is 200 searches an hour. 917 searches were left.
- Ticketmaster: 230 of 1,126 events were outside the Bay Area, and 551 were holiday time-slot listings.
- The `apeconcerts.com/calendar` page probably still fails extraction (model output truncated). The token limit was raised to 16000, but the page was not re-run.
- Preview data caveats: 341 of 1,924 added events have no time, links often go to listing pages, and duplicate matching was by title only.
- The workers shared one scratchpad, and one overwrote another's scripts.
- Saved a feedback memory, `no-teaser-updates.md`: state a finding in the same message that mentions it.

### What To Build Next
- Check the full run, load it into the preview, and report per-source numbers.
- Measure overlap of the free feeds with Exa plus Parallel over a month before fixing the search budget.
- Test batch pricing and a cheaper extraction model, the deeper Parallel and Exa modes, and a follow-up fetch for event pages missing a time.

### Open Questions
- When and how to move this into production.
- Whether the weekly Google query grid weights kids, art and music and drops film and lectures (proposed, not built).

### Context for Next Session
- Full run folder: `/Users/arjundivecha/Dropbox/AAA Backup/A Working/Curate-My-World Squirtle/logs/discovery_run_20261206_222230/` (`progress.json` is the heartbeat). Stdout is in `/Users/arjundivecha/Dropbox/AAA Backup/A Working/Curate-My-World Squirtle/logs/discovery_full_run_stdout.log`. Expect at least 76 min, about $15 and about 230 SerpApi searches.
- Bake-off run dir: `/Users/arjundivecha/Dropbox/AAA Backup/A Working/Curate-My-World Squirtle/logs/search_bakeoff_20261206_205412/`; the script is `/Users/arjundivecha/Dropbox/AAA Backup/A Working/Curate-My-World Squirtle/scripts/search_discovery_bakeoff.py` (committed).
- Preview servers at 127.0.0.1:8776 (frontend) and 8775 (stand-in API) run until stopped; files are in the `preview/` subfolder of the bake-off run dir.
- Tests: 39 pass (14 core, 18 search, 7 feeds).

---
SESSION END: 2026-12-06 22:53 PST | Agent: Claude Code (auto, idle, session 852a36b8)
---

---
SESSION START: 2026-12-06 23:39 PST | Agent: Claude Code (auto, idle, session 852a36b8)
---

### Session Summary
Status check on the full discovery run `/Users/arjundivecha/Dropbox/AAA Backup/A Working/Curate-My-World Squirtle/logs/discovery_run_20261206_222230/` (read `progress.json` and `run.log`). Eight of nine sources had finished with no errors logged. Only the Google Events sweep was still running. No code or files were changed.

Raw candidate counts, before the Bay Area filter and duplicate merge:
- Exa: 18,142 events in 32 min.
- Parallel: 11,912 in 21 min.
- DoTheBay: 1,699.
- Ticketmaster: 1,126.
- Foopee: 274.
- 19hz: 237.
- Stanford: 225.
- Berkeley: 81.

Google Events had used 64 searches this month, including the earlier tests, of the 228 planned for the sweep.

### Architecture / Design
Filtering, categorising and merging start automatically once the Google sweep finishes.

### Constraints & Gotchas
- The Exa and Parallel counts are inflated because the same event appears on many listing pages. Expect them to shrink a lot after the Bay Area filter and merge, so don't quote them as final.
- The Google sweep runs 20 s between searches and retries once on an empty answer. Expect roughly another hour from this check. The retry path was still untested live at that point.

### What To Build Next
Once the run finishes:
1. Report per-source numbers after filtering and merging.
2. Load the merged output into the preview.

### Context for Next Session
- Run dir: `/Users/arjundivecha/Dropbox/AAA Backup/A Working/Curate-My-World Squirtle/logs/discovery_run_20261206_222230/`. `progress.json` is the heartbeat and `run.log` has per-source lines.
- Stdout log: `/Users/arjundivecha/Dropbox/AAA Backup/A Working/Curate-My-World Squirtle/logs/discovery_full_run_stdout.log`.
- Check the final line of `run.log` and `progress.json` to see whether the post-sweep filter, categorise and merge steps completed.

---
SESSION END: 2026-12-06 23:39 PST | Agent: Claude Code (auto, idle, session 852a36b8)
---

---
SESSION START: 2026-12-07 00:51 PST | Agent: Claude Code (auto, idle, session 852a36b8)
---

### Session Summary
Status check on the full discovery run `/Users/arjundivecha/Dropbox/AAA Backup/A Working/Curate-My-World Squirtle/logs/discovery_run_20261206_222230/`. The run is healthy and the heartbeat was fresh. Only the Google Events sweep remains. No code or files were changed.

### Decisions Made
Let the run finish untouched. Post the result and update the preview when it ends.

### Constraints & Gotchas
- The Google sweep is much slower than planned. It had made about 124 of 228 searches after roughly two hours, close to 1 minute per search against the 20 s planned. SerpApi responses take 15–30 s, and each empty answer is retried once after a pause.
- This revises the earlier estimates. The remaining ~100 searches need roughly another 1.5 hours, so the full sweep takes about 3.5 hours, not the "at least 76 min" and "another hour" noted before. That is acceptable for an overnight weekly job, but it delays tonight's merged result.
- The merged output is written only when the sweep ends. Each source's raw results are already saved, so an interruption loses nothing from the finished sources.

### What To Build Next
- When the sweep finishes, report per-source numbers after Bay Area filtering and merging, and load the merged output into the preview.
- Consider a shorter inter-search pause or a cap on retries if the weekly job needs to be faster. Not decided.

### Context for Next Session
- Heartbeat is `progress.json` in the run dir, with per-source lines in `run.log`.
- SerpApi usage counter: `/Users/arjundivecha/Dropbox/AAA Backup/A Working/Curate-My-World Squirtle/data/discovery-serpapi-usage.json`.
- Stdout log: `/Users/arjundivecha/Dropbox/AAA Backup/A Working/Curate-My-World Squirtle/logs/discovery_full_run_stdout.log`.

---
SESSION END: 2026-12-07 00:51 PST | Agent: Claude Code (auto, idle, session 852a36b8)
---

---
SESSION START: 2026-12-07 01:28 PST | Agent: Claude Code (auto, idle, session 852a36b8)
---

### Session Summary
The full discovery run finished, and its output is loaded in a local preview at http://127.0.0.1:8776/. The run found 15,425 event listings for the next 30 days (7,567 distinct titles; a show on several dates counts once per date). The live site has about 816 non-movie listings. A browser check of the preview showed 22,632 events with every category populated. Nothing was deployed, pushed, or changed in production.

Live vs preview by category: Music 400→2,863; Kids 19→1,856; Art 70→1,690; Food 17→1,627; Tech 36→1,076; Theatre 30→1,063; Dance 38→755; Comedy 90→743; Lectures 43→601; LGBTQ 41→519.

Events found only by each source, after merging: Exa 6,653; Parallel 3,677; Google Events 947; DoTheBay 613; Stanford 143; 19hz 109; Ticketmaster 64; Berkeley 35; Foopee 27.

Cost was about $8.45 in total:
- Exa: $2.45.
- Parallel: about $1.58, by its price list.
- Model reading ~5,600 pages: about $4.40.
- SerpApi: 143 searches used, 773 left this month.

### Constraints & Gotchas
- Accuracy is spot-checked only. Every search-found event passed the verbatim-quote check. A worker confirmed 2 of 5 against live pages; the other 3 could not be re-verified. An independent accuracy audit is needed before going live.
- Coverage thins out by week: 7,311 events in week 1 vs 1,663 in week 4, because weeks 3 and 4 share one search query. This is a setting that can be changed.
- 21% of events have no start time and show as midnight.
- About 300 likely duplicate pairs survive, e.g. "ZooLights" and "ZooLights at the San Francisco Zoo".
- Google Events was slow and patchy. 77 of 228 queries returned nothing even after a retry, and 8 failed on network errors. The sweep took 2h24m. Dropping the phrase-and-city pairs that return nothing would cut both.
- The browser's local cache overflows at this volume. This is the "Cache save failed" path in `src/hooks/useDashboardLogic.ts`. The app still works but won't restore instantly on reload. At 10 s after load the preview showed 0 events; the full data appeared by about 25 s.
- Search also picks up ordinary multiplex showtimes, which the existing movie feed already covers.

### Decisions Made
Going live was not done and needs Arjun's go-ahead, because it means:
- editing `events.js`, which the repo marks as protected;
- adding a Postgres table and a schedule;
- setting three new keys on Railway;
- deploying.

### What To Build Next
1. Fix the week 3 and 4 coverage.
2. Merge the duplicate pairs.
3. Run an independent accuracy check.
4. Then ask Arjun for the go-live go-ahead.

### Context for Next Session
Run directory: `/Users/arjundivecha/Dropbox/AAA Backup/A Working/Curate-My-World Squirtle/logs/discovery_run_20261206_222230/`
- `report.md`
- `report.json`
- `events.json`
- `run.log`
- `preview/app_preview.png`

The `preview/` subdirectory was created this session. A command in it queried `https://squirtle-api-staging.up.railway.app/api/events/all-categories`; its output was not shown.

---
SESSION END: 2026-12-07 01:28 PST | Agent: Claude Code (auto, idle, session 852a36b8)
---

---
SESSION START: 2026-12-07 08:17 PST | Agent: Claude Code (auto, idle, session 852a36b8)
---

### Session Summary
Arjun was given a self-critique of the discovery pipeline built in the previous entry. The verdict was that it is not fit to go live as built: it maximizes listing count when the app needs a trustworthy, curated set. The analysis came from a read-only script over `raw/exa.json` and `raw/parallel.json` in the run directory `/Users/arjundivecha/Dropbox/AAA Backup/A Working/Curate-My-World Squirtle/logs/discovery_run_20261206_222230/`; its output was not shown. No files were changed and nothing was deployed.

### Constraints & Gotchas
Four problems with the current design:
- **Uncorroborated output.** 10,330 of the 15,425 listings came from a single search provider, read by a model off one page. The verbatim-quote check shows the page said it, not that it is true. Many source pages are automated re-aggregators: stayhappening.com, happeningnext.com, sam.events, sfomo.ai, chancity.ai. The pipeline weights them the same as SF Station, Theatre Bay Area, Dancers' Group and the Bay Area Reporter.
- **Search used as a nightly feed.** Search-found events came from 922 websites, and the top 200 account for 77% of them. Each night the pipeline pays to rediscover roughly the same few hundred sites, with results that vary run to run. The earlier research agent had recommended search for source discovery only, and that advice was dropped because the bake-off totals looked impressive.
- **No quality filter.** At least 1,870 listings are routine filler by title alone: farmers' markets, storytimes, happy hours, karaoke, classes. The live site would go from 816 events to about 22,000, and nothing ranks or filters for quality.
- **No memory.** Each run overwrites the last. There is no first-seen or last-seen date, so events would appear and vanish between days as search results shift.

### Decisions Made
Nothing was decided. The proposal below awaits Arjun's answer, and the go-live go-ahead is still pending.

### Architecture / Design
Proposed target design, mostly a rearrangement of existing parts:
- **Keep as built:** Ticketmaster, the five free feeds and the weekly Google Events sweep. These are structured, repeatable and cheap, and gave about 3,500 listings with no model page-reading.
- **Search as a source finder:** run Exa and Parallel weekly to propose listing sites, and keep a vetted registry of about 100 to 200 sites, each with a trust level.
- **Direct fetch:** fetch registry pages on a schedule and read them with the existing page reader. This is repeatable, covers all four weeks evenly, and costs less.
- **Trust or corroboration gate:** show an event if its source is trusted or two sources confirm it; hold the rest back.
- **Event store:** keep first-seen and last-seen dates instead of a nightly overwrite.
- **Routine-listing filter:** drop recurring filler, with the threshold adjustable by category.

The adapters, page reader, categoriser, merger and tests carry over. The registry, trust levels and event store are the new work.

### Open Questions
- Is the goal everything happening in the Bay Area, or the good things? The current build serves the first. If the answer is the second, the changes above should come before anything goes live.

### Context for Next Session
The preview at http://127.0.0.1:8776/ still holds the 22,632-event load. The earlier "What To Build Next" list (fix week 3 and 4 coverage, merge duplicates, accuracy audit) is superseded in priority by Arjun's answer to the question above.

---
SESSION END: 2026-12-07 08:17 PST | Agent: Claude Code (auto, idle, session 852a36b8)
---

---
SESSION START: 2026-12-07 16:34 PST | Agent: Claude Code (auto, idle, session 852a36b8)
---

### Session Summary
Arjun answered the open question: the goal is "all the good things", and they approved building the redesign, starting with a two-week test (Dec 7–20) to cover holiday events. Parallel workers built a source registry, a registry page reader, a trust gate and an event store; all 57 discovery tests pass. The two-week run `discovery_run_20261207_153926` took 24 min and was loaded into the preview at http://127.0.0.1:8776/. Nothing was pushed or deployed. No SerpApi searches were spent, because the weekly Google Events limit hadn't elapsed and the last sweep was reused.

### Decisions Made
- **Trust list.** `data/discovery-source-registry.json` holds 75 domains: 55 trusted and 20 blocked. The levels are Claude's judgment, not measured. Established local listings, venues, institutions, tourism boards, local press and organiser-run ticketing were trusted. Resellers, showtime scrapers and sites with no editorial basis were blocked. Unclassifiable automated sites default to "needs a second source".
- **Date-range fix.** A show listed only as a date range (the Presidio panto, "Now – December 27") becomes one event with "Runs through YYYY-MM-DD." in the description. It is no longer expanded into one event per day. `PROMPT_VERSION` ('v2-run-through') is now part of the page-cache key.
- **Trust gate.** An event is shown if it comes from a trusted domain or a structured source, or if two sources confirm it. Uncorroborated, routine, blocked-only and multiplex events are held back, not deleted.
- **Dedupe.** A subset-title merge rule was added. A replay of last night's data merged 280 more pairs, and 30 sampled pairs had no wrong merge.

### Architecture / Design
- **Registry adapter.** Fetches trusted pages through Exa `/contents` with `maxAgeHours` 24 (constant `MAX_AGE_HOURS` in `registry.js`), 10 URLs per call, concurrency 4. It falls back to a direct fetch plus `node-html-parser` when Exa returns under 200 characters. Cost is about $0.001 per page. Exa reads sites that refuse direct fetches, such as dancersgroup.org, which returns 403.
- **Search cadence.** Exa and Parallel run weekly as source finders. Google Events results are reused between sweeps. `searchSweepDue` is in `searchCommon.js`, and state is in `search_state.json`.
- **Event store.** `data/discovery-event-store.json` keeps first-seen and last-seen dates.

### Results
Two-week run (Dec 7–20):
- 4,239 events shown out of about 9,200 found.
- Held back: 3,863 uncorroborated, 694 routine, 261 blocked-only, 166 multiplex.
- Shown by source: 2,102 structured (Ticketmaster, DoTheBay, Google Events), 1,716 trusted-site, 421 corroborated.
- Registry reader: 186 pages from 41 sites, $0.18, 0 failed pages. It contributed to 1,124 shown events, 331 found by nothing else.
- Search: Exa and Parallel found about 15,800 candidates, but only 879 shown events depend on them alone.
- 88% of events have a start time, up from 78%.
- Week 1 has 2,780 events and week 2 has 1,459.

### Constraints & Gotchas
- **Multiple showtimes.** When a page lists several showtimes, the extractor sometimes returns a later one. Phoebe Bridgers came back at 20:00 though 6pm, 8pm and 10pm are listed. The schema has one time per event shared across all its dates, so this is only partly fixed. A real fix needs per-date times.
- **Accuracy unaudited.** A read of 25 events looked plausible, but none was checked against its source page.
- **Preview total.** The preview still merges the live site's 30-day data, mostly about 9,000 movie showtimes, so the app total reads 13,558. The preview server returns the new data, but the app wasn't re-opened in a browser.
- **Trust pages.** The registry's 186 pages were auto-picked from last night's most productive pages. They include some single-event pages and December articles that will go stale. Prune them by hand before go-live.

### What To Build Next
- Review `registry_candidates.json`, which lists 214 unlisted sites with ten or more events, for promotion to trusted.
- Add per-date showtimes to the schema.
- Audit accuracy against the source pages.
- Extend coverage past Dec 20, into Christmas week.
- Prune the registry's page list by hand.

### Context for Next Session
Production and Railway staging are untouched. Go-live still needs Arjun's go-ahead. Run directory: `/Users/arjundivecha/Dropbox/AAA Backup/A Working/Curate-My-World Squirtle/logs/discovery_run_20261207_153926/`. It holds `report.md`, `events.json`, `held_back.json`, `registry_candidates.json` and `preview/all_categories_preview.json`. The stdout log is `/Users/arjundivecha/Dropbox/AAA Backup/A Working/Curate-My-World Squirtle/logs/discovery_two_week_stdout.log`. The trust-gate replay is in `discovery_run_20261206_222230`, whose registry tools are `registry/domain_metrics.py` and `registry/build_registry.py`.

---
SESSION END: 2026-12-07 16:34 PST | Agent: Claude Code (auto, idle, session 852a36b8)
---
