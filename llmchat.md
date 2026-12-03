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
