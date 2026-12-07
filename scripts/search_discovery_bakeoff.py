#!/usr/bin/env python3
"""
SCRIPT NAME: search_discovery_bakeoff.py
VERSION: 1.0 (2026-12-06)

DESCRIPTION
    Head-to-head test of web-search providers as an event-DISCOVERY source for Squirtle.
    For each of the 12 Squirtle categories it asks every provider the same two questions
    ("<category> events in <region> between Dec 7 and Dec 13, 2026", once for
    SF/Oakland/Berkeley and once for the South Bay/Peninsula/Marin), takes the pages each
    provider returns, extracts dated events from them with a fast LLM (each event must
    quote a verbatim snippet from the page, which is checked deterministically), and then
    scores each provider on: distinct valid Bay Area events found, how many of those the
    live Squirtle site does not list, and its share of everything found by any provider.

    Three stages, each resumable (work is checkpointed per unit, atomic writes):
      search   - call each provider once per (category, region); save raw JSON
      extract  - LLM extraction per returned page; append to extracted.jsonl
      score    - dedupe, compare with the live site, write summary.json / results.xlsx

    Providers: Exa, Perplexity Search API, Firecrawl search, Tavily, Parallel, SerpApi
    (Google Events engine, structured results).

INPUT FILES
    /Users/arjundivecha/Dropbox/AAA Backup/A Working/Curate-My-World Squirtle/curate-events-api/.env   (EXA, PERPLEXITY keys)
    /Users/arjundivecha/Dropbox/AAA Backup/A Working/Curate-My-World Squirtle/.env                     (OPENROUTER key)
    /Users/arjundivecha/Dropbox/AAA Backup/.env.txt                                                    (fallback keys; first key wins)
    Live site: https://squirtle-api-staging.up.railway.app/api/events/all-categories (read once, saved as site.json)

OUTPUT FILES (RUN = /Users/arjundivecha/Dropbox/AAA Backup/A Working/Curate-My-World Squirtle/logs/search_bakeoff_<timestamp>/)
    RUN/raw/<provider>__<category>__<region>.json   raw provider responses
    RUN/site.json                                    live-site snapshot used for comparison
    RUN/extracted.jsonl                              one line per extracted page
    RUN/events.parquet, RUN/results.xlsx             every event; per-provider and per-category tables
    RUN/summary.json                                 headline numbers
    RUN/progress.json, RUN/run.log                   heartbeat and log

DEPENDENCIES
    Python 3.9+, pandas, openpyxl, pyarrow; /Users/arjundivecha/code/claude-skills/_shared/latest_model.py

USAGE
    python3 scripts/search_discovery_bakeoff.py --run-dir <RUN> [--stage search|extract|score|all] [--smoke]

NOTES
    Spends a small amount on each provider's API (24 calls each; SerpApi 72, three city searches per slot) and on
    LLM extraction through OpenRouter. The extraction model is resolved at run time; no
    model ID is hardcoded. Fail is fail: a provider that errors is recorded as an error,
    never as zero events.
"""
import argparse, concurrent.futures as cf, datetime as dt, json, os, re, sys, threading, time, urllib.error, urllib.parse, urllib.request

ROOT = "/Users/arjundivecha/Dropbox/AAA Backup/A Working/Curate-My-World Squirtle"
ENV_FILES = [f"{ROOT}/curate-events-api/.env", f"{ROOT}/.env", "/Users/arjundivecha/Dropbox/AAA Backup/.env.txt"]
SITE_URL = "https://squirtle-api-staging.up.railway.app/api/events/all-categories"
WIN_START, WIN_END = dt.date(2026, 12, 7), dt.date(2026, 12, 13)
WIN_TEXT = "between December 7 and December 13, 2026"
N_RESULTS = 20
MAX_CHARS = 8000

REGIONS = {
    "core": "San Francisco, Oakland or Berkeley",
    "outer": "San Jose, the Peninsula, Marin or elsewhere in the San Francisco Bay Area outside San Francisco",
}
# Google Events ignores paging and date chips (measured 2026-12-06: identical results), and a
# city-level query returns up to 30 events with almost no overlap between cities. So SerpApi
# gets three city searches per (category, region) slot: 72 searches in all, versus 24 for the others.
SERP_CITIES = {"core": ["San Francisco", "Oakland", "Berkeley"], "outer": ["San Jose", "Palo Alto", "Walnut Creek"]}
SERP_KW = {"music": "concerts", "theatre": "theater", "comedy": "comedy shows", "movies": "film screenings", "art": "art events",
           "food": "food events", "tech": "tech events", "lectures": "author talks and lectures", "kids": "kids events",
           "desi": "indian events", "dance": "dance performances", "lgbtq": "drag shows"}
# category -> (natural-language subject, short keyword phrase for Google Events)
CATEGORIES = {
    "music": ("live music concerts and club shows", "concerts live music"),
    "theatre": ("plays and musicals on stage", "theatre plays musicals"),
    "comedy": ("stand-up comedy and improv shows", "comedy shows"),
    "movies": ("repertory film screenings, film festivals and special movie events", "film screenings festival"),
    "art": ("art gallery opening receptions, artist talks and museum events", "art gallery opening reception"),
    "food": ("food and drink events such as tastings, pop-up dinners and food festivals", "food wine tasting events"),
    "tech": ("tech meetups, AI talks, hackathons and startup events", "tech meetup AI events"),
    "lectures": ("author readings, public lectures and talks", "author talk lecture"),
    "kids": ("family and children's events", "kids family events"),
    "desi": ("Indian and South Asian cultural events, concerts and dance performances", "Indian desi Bollywood events"),
    "dance": ("dance performances including ballet and contemporary dance", "dance performance ballet"),
    "lgbtq": ("LGBTQ and queer events, drag shows and parties", "LGBTQ drag show events"),
}
PROVIDERS = ["exa", "perplexity", "firecrawl", "tavily", "parallel", "serpapi"]

LOCK = threading.Lock()
RUN = None


def log(msg):
    line = f"{dt.datetime.now().strftime('%H:%M:%S')} {msg}"
    with LOCK:
        print(line, flush=True)
        with open(f"{RUN}/run.log", "a") as f:
            f.write(line + "\n")


def atomic_write(path, text):
    tmp = f"{path}.{os.getpid()}.tmp"
    with open(tmp, "w") as f:
        f.write(text)
    os.replace(tmp, path)


def progress(**kw):
    kw["updated"] = dt.datetime.now().isoformat(timespec="seconds")
    with LOCK:  # threads share one temp file; serialize the write
        atomic_write(f"{RUN}/progress.json", json.dumps(kw))


def load_keys():
    keys = {}
    for path in ENV_FILES:
        if not os.path.exists(path):
            continue
        for line in open(path, errors="ignore"):
            m = re.match(r"\s*(?:export\s+)?([A-Z0-9_]+)\s*=\s*(.+?)\s*$", line)
            if m and m.group(1) not in keys:
                # drop trailing inline comments ("value #note"), then quotes
                keys[m.group(1)] = re.sub(r"\s+#.*$", "", m.group(2)).strip().strip('"').strip("'")
    return keys


def http(method, url, headers=None, body=None, timeout=90):
    data = json.dumps(body).encode() if body is not None else None
    h = {"User-Agent": "event-research/1.0", "Accept": "application/json"}
    if data:
        h["Content-Type"] = "application/json"
    h.update(headers or {})
    req = urllib.request.Request(url, data=data, headers=h, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return json.loads(r.read().decode("utf-8", "ignore"))
    except urllib.error.HTTPError as e:
        raise RuntimeError(f"HTTP {e.code}: {e.read(600).decode('utf-8', 'ignore')}")


def nl_query(cat, region):
    return f"{CATEGORIES[cat][0]} in {REGIONS[region]} {WIN_TEXT}, with venue, date and time"


# ---- providers: each returns (raw_response, [ {url,title,text} ]) --------------------
def p_exa(K, cat, region):
    raw = http("POST", "https://api.exa.ai/search", {"x-api-key": K["EXA_API_KEY"]},
               {"query": nl_query(cat, region), "numResults": N_RESULTS, "type": "auto",
                "contents": {"text": {"maxCharacters": MAX_CHARS}}})
    return raw, [{"url": r.get("url"), "title": r.get("title"), "text": r.get("text") or ""} for r in raw.get("results", [])]


def p_perplexity(K, cat, region):
    raw = http("POST", "https://api.perplexity.ai/search", {"Authorization": f"Bearer {K['PERPLEXITY_API_KEY']}"},
               {"query": nl_query(cat, region), "max_results": N_RESULTS, "max_tokens_per_page": 2048})
    return raw, [{"url": r.get("url"), "title": r.get("title"), "text": r.get("snippet") or ""} for r in raw.get("results", [])]


def p_firecrawl(K, cat, region):
    raw = http("POST", "https://api.firecrawl.dev/v2/search", {"Authorization": f"Bearer {K['FIRECRAWL_API_KEY']}"},
               {"query": nl_query(cat, region), "limit": N_RESULTS,
                "scrapeOptions": {"formats": ["markdown"], "onlyMainContent": True}}, timeout=180)
    d = raw.get("data") or {}
    rows = d.get("web", []) if isinstance(d, dict) else d
    return raw, [{"url": r.get("url") or (r.get("metadata") or {}).get("sourceURL"),
                  "title": r.get("title") or (r.get("metadata") or {}).get("title"),
                  "text": (r.get("markdown") or r.get("description") or "")[:MAX_CHARS]} for r in rows]


def p_tavily(K, cat, region):
    raw = http("POST", "https://api.tavily.com/search", {"Authorization": f"Bearer {K['TAVILY_API_KEY']}"},
               {"query": nl_query(cat, region)[:390], "max_results": N_RESULTS, "search_depth": "advanced",
                "include_raw_content": "markdown"}, timeout=120)
    return raw, [{"url": r.get("url"), "title": r.get("title"),
                  "text": (r.get("raw_content") or r.get("content") or "")[:MAX_CHARS]} for r in raw.get("results", [])]


def p_parallel(K, cat, region):
    raw = http("POST", "https://api.parallel.ai/v1beta/search",
               {"x-api-key": K["PARALLEL_API_KEY"], "parallel-beta": "search-extract-2025-10-10"},
               {"objective": nl_query(cat, region), "max_results": N_RESULTS, "max_chars_per_result": MAX_CHARS}, timeout=120)
    out = []
    for r in raw.get("results", []):
        ex = r.get("excerpts") or []
        out.append({"url": r.get("url"), "title": r.get("title"), "text": ("\n".join(ex) if isinstance(ex, list) else str(ex))[:MAX_CHARS]})
    return raw, out


def p_serpapi(K, cat, region):
    raws, pages = [], []
    for city in SERP_CITIES[region]:
        q = urllib.parse.urlencode({"engine": "google_events", "q": f"{SERP_KW[cat]} in {city}", "hl": "en", "gl": "us", "api_key": K["SERPAPI_API_KEY"]})
        raw = http("GET", f"https://serpapi.com/search.json?{q}")
        raw.pop("search_parameters", None)
        raws.append(raw)
        events = raw.get("events_results") or []
        # one synthetic "page" per city holding the structured events, so the same extractor and checks apply
        lines = [f"- {e.get('title')} | {(e.get('date') or {}).get('when')} 2026 | {', '.join(e.get('address') or [])} | {(e.get('venue') or {}).get('name', '')} | {e.get('link')}" for e in events]
        if lines:
            pages.append({"url": f"serpapi:google_events:{cat}:{city}", "title": f"Google Events results for {SERP_KW[cat]} in {city}, retrieved 2026-12-06 (upcoming events)", "text": "\n".join(lines)})
    return {"searches": raws}, pages


FUNCS = {"exa": p_exa, "perplexity": p_perplexity, "firecrawl": p_firecrawl, "tavily": p_tavily, "parallel": p_parallel, "serpapi": p_serpapi}


def stage_search(K, smoke, only=None):
    os.makedirs(f"{RUN}/raw", exist_ok=True)
    jobs = [(p, c, r) for p in PROVIDERS for c in CATEGORIES for r in REGIONS]
    if smoke:
        jobs = [(p, "theatre", "core") for p in PROVIDERS]
    if only:
        jobs = [j for j in jobs if j[0] in only]
    done = [0]

    def one(job):
        p, c, r = job
        path = f"{RUN}/raw/{p}__{c}__{r}.json"
        if os.path.exists(path) and "error" not in json.load(open(path)):
            return
        t = time.time()
        try:
            raw, pages = FUNCS[p](K, c, r)
            rec = {"provider": p, "category": c, "region": r, "secs": round(time.time() - t, 1), "pages": pages, "raw": raw}
            log(f"search {p:10} {c:8} {r:5} -> {len(pages)} pages, {sum(len(x['text']) for x in pages)} chars, {rec['secs']}s")
        except Exception as e:
            rec = {"provider": p, "category": c, "region": r, "error": str(e)[:800]}
            log(f"search {p:10} {c:8} {r:5} FAILED {str(e)[:300]}")
        atomic_write(path, json.dumps(rec))
        with LOCK:
            done[0] += 1
        progress(stage="search", done=done[0], total=len(jobs))

    # per-provider serial, providers in parallel (polite to each API)
    def run_provider(p):
        for j in [j for j in jobs if j[0] == p]:
            one(j)
    with cf.ThreadPoolExecutor(len(PROVIDERS)) as ex:
        list(ex.map(run_provider, sorted({j[0] for j in jobs})))


# ---- extraction ----------------------------------------------------------------------
EXTRACT_SYS = f"""You extract events from one web page for an events calendar. Return ONLY JSON:
{{"events":[{{"title":str,"venue":str,"city":str,"dates":["YYYY-MM-DD",...],"evidence":str,"bay_area":bool,"ongoing":bool}}]}}
Rules:
- Include only events with at least one occurrence on a date {WIN_TEXT} (inclusive). "dates" lists only the occurrence dates inside that window.
- A multi-week theatre run or festival counts if the page shows it running during the window; list the in-window dates the page supports.
- "ongoing" is true only for open-ended things such as an exhibition simply on view, with no specific happening (opening, talk, performance) in the window.
- "bay_area" is true only if the venue is in the nine-county San Francisco Bay Area (San Francisco, Alameda, Contra Costa, Marin, Napa, San Mateo, Santa Clara, Solano, Sonoma).
- "evidence" must be an exact, verbatim snippet (20-150 characters) copied from the page that shows this event's title or its date. Do not paraphrase.
- Never invent an event, venue or date. If the year is not stated, assume 2026 only when the page is clearly a current listing. If nothing qualifies return {{"events":[]}}.
- At most 60 events."""


def norm(s):
    return re.sub(r"\s+", " ", re.sub(r"[^a-z0-9 ]", " ", (s or "").lower())).strip()


def llm_extract(K, model, page):
    body = {"model": model, "max_tokens": 6000, "response_format": {"type": "json_object"},
            "messages": [{"role": "system", "content": EXTRACT_SYS},
                         {"role": "user", "content": f"URL: {page['url']}\nTITLE: {page['title']}\n\nPAGE TEXT:\n{page['text'][:MAX_CHARS + 4000]}"}]}
    last = None
    for attempt in range(3):
        try:
            raw = http("POST", "https://openrouter.ai/api/v1/chat/completions", {"Authorization": f"Bearer {K['OPENROUTER_API_KEY']}"}, body, timeout=180)
            txt = raw["choices"][0]["message"]["content"]
            m = re.search(r"\{.*\}", txt, re.S)
            evs = json.loads(m.group(0)).get("events", [])
            return evs, raw.get("usage", {})
        except Exception as e:
            last = e
            time.sleep(3 * (attempt + 1))
    raise RuntimeError(f"extraction failed: {str(last)[:300]}")


def stage_extract(K, model):
    out_path = f"{RUN}/extracted.jsonl"
    seen = set()
    if os.path.exists(out_path):
        for line in open(out_path):
            r = json.loads(line)
            if "error" not in r:
                seen.add((r["provider"], r["category"], r["region"], r["url"]))
    todo = []
    for fn in sorted(os.listdir(f"{RUN}/raw")):
        rec = json.load(open(f"{RUN}/raw/{fn}"))
        for pg in rec.get("pages", []):
            if pg.get("url") and len(pg.get("text") or "") >= 80 and (rec["provider"], rec["category"], rec["region"], pg["url"]) not in seen:
                todo.append((rec, pg))
    log(f"extract: {len(todo)} pages to do, {len(seen)} already done, model {model}")
    done = [0]

    def one(item):
        rec, pg = item
        row = {"provider": rec["provider"], "category": rec["category"], "region": rec["region"], "url": pg["url"], "chars": len(pg["text"])}
        try:
            evs, usage = llm_extract(K, model, pg)
            hay = norm(pg["text"] + " " + (pg["title"] or ""))
            good = []
            for e in evs if isinstance(evs, list) else []:
                if not isinstance(e, dict) or not e.get("title"):
                    continue
                e["evidence_ok"] = bool(e.get("evidence")) and norm(e["evidence"]) in hay and len(norm(e["evidence"])) >= 12
                good.append(e)
            row.update(events=good, usage=usage)
        except Exception as e:
            row["error"] = str(e)[:400]
        with LOCK:
            with open(out_path, "a") as f:
                f.write(json.dumps(row) + "\n")
            done[0] += 1
            if done[0] % 50 == 0:
                print(f"  extracted {done[0]}/{len(todo)}", flush=True)
        progress(stage="extract", done=done[0], total=len(todo))

    with cf.ThreadPoolExecutor(12) as ex:
        list(ex.map(one, todo))


# ---- scoring -------------------------------------------------------------------------
STOP = set("the a an and of at in on with presents present live tour show event san francisco sf bay area 2026 feat featuring ft".split())


def toks(s):
    return frozenset(t for t in norm(s).split() if t not in STOP and len(t) > 1)


def same(a, b):
    if not a or not b:
        return False
    if min(len(a), len(b)) < 2:  # one-word titles ("Kids", "Raven") only match exactly
        return a == b
    inter = len(a & b)
    return inter / min(len(a), len(b)) >= 0.8 and inter >= 2


def stage_score():
    import pandas as pd
    site_path = f"{RUN}/site.json"
    if not os.path.exists(site_path):
        q = urllib.parse.urlencode({"location": "San Francisco, CA", "date_range": "next 30 days"})
        atomic_write(site_path, json.dumps(http("GET", f"{SITE_URL}?{q}", timeout=120)))
    site = json.load(open(site_path))
    if not (site.get("metadata") or {}).get("dbCache"):
        raise RuntimeError("live site returned no database cache; comparison would be meaningless")
    site_all, site_win = [], {}
    for c, evs in site["eventsByCategory"].items():
        for e in evs:
            t = toks(e.get("title"))
            site_all.append(t)
            try:
                d = (dt.datetime.fromisoformat(e["startDate"].replace("Z", "+00:00")) - dt.timedelta(hours=8)).date()
            except Exception:
                continue
            if WIN_START <= d <= WIN_END and e.get("source") != "scenef":
                site_win.setdefault(c, set()).add((norm(e.get("title")), norm(e.get("venue"))))
    site_idx = {}
    for t in site_all:
        for w in t:
            site_idx.setdefault(w, []).append(t)

    def on_site(t):
        return any(same(t, s) for w in t for s in site_idx.get(w, []))

    rows, page_rows, errs = [], [], 0
    for line in open(f"{RUN}/extracted.jsonl"):
        r = json.loads(line)
        if "error" in r:
            errs += 1
            continue
        page_rows.append({"provider": r["provider"], "category": r["category"], "region": r["region"], "url": r["url"], "chars": r["chars"],
                          "events": len(r["events"]), "cost_in": (r.get("usage") or {}).get("prompt_tokens"), "cost_out": (r.get("usage") or {}).get("completion_tokens")})
        for e in r["events"]:
            dates = [d for d in (e.get("dates") or []) if isinstance(d, str) and re.match(r"\d{4}-\d\d-\d\d$", d) and WIN_START.isoformat() <= d <= WIN_END.isoformat()]
            rows.append({"provider": r["provider"], "category": r["category"], "region": r["region"], "url": r["url"],
                         "title": str(e.get("title")), "venue": str(e.get("venue") or ""), "city": str(e.get("city") or ""),
                         "dates": ",".join(sorted(set(dates))), "n_dates": len(set(dates)), "bay_area": bool(e.get("bay_area")),
                         "ongoing": bool(e.get("ongoing")), "evidence_ok": bool(e.get("evidence_ok")), "evidence": str(e.get("evidence") or "")})
    df = pd.DataFrame(rows)
    df["valid"] = df.bay_area & df.evidence_ok & (df.n_dates > 0) & ~df.ongoing
    # cluster valid events into distinct events (title similarity within a category)
    clusters = []  # (category, tokens, id)
    ids = []
    for _, r in df.iterrows():
        if not r.valid:
            ids.append(-1)
            continue
        t = toks(r.title)
        hit = next((cid for c, ct, cid in clusters if c == r.category and same(t, ct)), None)
        if hit is None:
            hit = len(clusters)
            clusters.append((r.category, t, hit))
        ids.append(hit)
    df["event_id"] = ids
    df["on_site"] = [on_site(toks(t)) if v else False for t, v in zip(df.title, df.valid)]
    df.to_parquet(f"{RUN}/events.parquet")
    v = df[df.valid]
    union = v.groupby("category").event_id.nunique()
    union_new = v[~v.on_site].groupby("category").event_id.nunique()

    prov = []
    for p in PROVIDERS:
        d, vp = df[df.provider == p], v[v.provider == p]
        raw_files = [json.load(open(f"{RUN}/raw/{f}")) for f in os.listdir(f"{RUN}/raw") if f.startswith(p + "__")]
        prov.append({"provider": p, "searches_ok": sum("error" not in x for x in raw_files), "searches_failed": sum("error" in x for x in raw_files),
                     "pages": sum(len(x.get("pages", [])) for x in raw_files),
                     "avg_secs": round(sum(x.get("secs", 0) for x in raw_files) / max(1, len(raw_files)), 1),
                     "extracted": len(d), "rejected_out_of_area": int((~d.bay_area).sum()), "rejected_evidence": int((d.bay_area & ~d.evidence_ok).sum()),
                     "distinct_valid_events": int(vp.event_id.nunique()), "not_on_site": int(vp[~vp.on_site].event_id.nunique()),
                     "share_of_union_pct": round(100 * vp.event_id.nunique() / max(1, v.event_id.nunique()), 1),
                     "only_this_provider": int((v.groupby("event_id").provider.nunique() == 1)[lambda s: s].index.isin(vp.event_id).sum())})
    prov_df = pd.DataFrame(prov)
    cat = v.groupby(["category", "provider"]).event_id.nunique().unstack(fill_value=0).reindex(index=list(CATEGORIES), columns=PROVIDERS, fill_value=0)
    cat["union_all_providers"] = union.reindex(cat.index, fill_value=0)
    cat["union_not_on_site"] = union_new.reindex(cat.index, fill_value=0)
    cat["site_events_in_window"] = [len(site_win.get(c, ())) for c in cat.index]
    with pd.ExcelWriter(f"{RUN}/results.xlsx") as xw:
        prov_df.to_excel(xw, sheet_name="by_provider", index=False)
        cat.to_excel(xw, sheet_name="by_category")
        df.sort_values(["category", "event_id", "provider"]).to_excel(xw, sheet_name="all_events", index=False)
        pd.DataFrame(page_rows).to_excel(xw, sheet_name="pages", index=False)
    pages = pd.DataFrame(page_rows)
    summary = {"window": [WIN_START.isoformat(), WIN_END.isoformat()], "extraction_errors": errs,
               "union_distinct_valid_events": int(v.event_id.nunique()), "union_not_on_site": int(v[~v.on_site].event_id.nunique()),
               "site_events_in_window_ex_movie_showtimes": int(sum(len(x) for x in site_win.values())),
               "llm_tokens": {"in": int(pages.cost_in.fillna(0).sum()), "out": int(pages.cost_out.fillna(0).sum())},
               "by_provider": prov, "by_category": json.loads(cat.reset_index().to_json(orient="records"))}
    atomic_write(f"{RUN}/summary.json", json.dumps(summary, indent=1))
    print(prov_df.to_string(index=False))
    print(cat.to_string())
    print({k: summary[k] for k in ("union_distinct_valid_events", "union_not_on_site", "site_events_in_window_ex_movie_showtimes", "extraction_errors", "llm_tokens")})


def main():
    global RUN
    ap = argparse.ArgumentParser()
    ap.add_argument("--run-dir", required=True)
    ap.add_argument("--stage", default="all", choices=["search", "extract", "score", "all"])
    ap.add_argument("--smoke", action="store_true", help="one query per provider only")
    ap.add_argument("--providers", default="", help="comma list; limit the search stage to these providers")
    a = ap.parse_args()
    RUN = a.run_dir
    os.makedirs(RUN, exist_ok=True)
    K = load_keys()
    t0 = time.time()
    if a.stage in ("search", "all"):
        stage_search(K, a.smoke, [x for x in a.providers.split(",") if x])
    if a.stage in ("extract", "all"):
        sys.path.insert(0, "/Users/arjundivecha/code/claude-skills/_shared")
        from latest_model import resolve
        model = resolve("anthropic", tier="fast", via="openrouter")
        stage_extract(K, model)
    if a.stage in ("score", "all"):
        stage_score()
    log(f"done stage={a.stage} elapsed {round(time.time() - t0)}s")


if __name__ == "__main__":
    main()
