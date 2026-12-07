/**
 * discovery/lib/http.js
 * fetch helpers with timeout and bounded retry. No file inputs or outputs.
 */
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';

export class HttpError extends Error {
  constructor(status, body, url) { super(`HTTP ${status} for ${url.split('?')[0]}: ${String(body).slice(0, 300)}`); this.status = status; }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Returns the Response text. Retries on network errors, 429 and 5xx. Never retries other 4xx. */
export async function fetchText(url, { method = 'GET', headers = {}, body, timeoutMs = 60000, retries = 2 } = {}) {
  let last;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url, {
        method, body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)),
        headers: { 'User-Agent': UA, ...(body !== undefined && typeof body !== 'string' ? { 'Content-Type': 'application/json' } : {}), ...headers },
        signal: AbortSignal.timeout(timeoutMs),
      });
      const text = await res.text();
      if (res.ok) return text;
      last = new HttpError(res.status, text, url);
      if (res.status !== 429 && res.status < 500) throw last;
    } catch (err) {
      if (err instanceof HttpError && err.status !== 429 && err.status < 500) throw err;
      last = err;
    }
    if (attempt < retries) await sleep(2000 * (attempt + 1));
  }
  throw last;
}

export async function fetchJson(url, opts) {
  const text = await fetchText(url, opts);
  try { return JSON.parse(text); } catch { throw new Error(`non-JSON response from ${url.split('?')[0]}: ${text.slice(0, 200)}`); }
}

/** Run async fn over items with a concurrency limit; preserves order. */
export async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) { const n = i++; out[n] = await fn(items[n], n); }
  }));
  return out;
}
