/**
 * discovery/extract/llm.js
 * One place for model calls in the discovery pipeline (OpenRouter chat completions, JSON answers).
 * No file inputs or outputs. Model IDs are never hardcoded: OpenRouter "~latest" aliases are
 * resolved to the current concrete model at run time (cached 6 h), as scripts/scrape-venues.js does.
 * Primary = the fast Claude tier (the model the bake-off measured); fallback = the fast DeepSeek tier.
 */
import { requireKey } from '../lib/env.js';
import { fetchJson } from '../lib/http.js';

const ALIASES = { primary: '~anthropic/claude-haiku-latest', fallback: '~deepseek/deepseek-flash-latest' };
const aliasCache = new Map();
export const usage = { calls: 0, promptTokens: 0, completionTokens: 0, failures: 0 };

export async function latestModel(alias) {
  const hit = aliasCache.get(alias);
  if (hit && Date.now() - hit.t < 6 * 3600_000) return hit.slug;
  const data = await fetchJson(`https://openrouter.ai/api/v1/model/${alias}`, { timeoutMs: 30000 });
  const slug = data?.data?.alias_target?.slug;
  if (!slug) { if (hit) return hit.slug; throw new Error(`cannot resolve model alias ${alias}`); }
  aliasCache.set(alias, { slug, t: Date.now() });
  return slug;
}

async function once(alias, system, user, maxTokens) {
  const raw = await fetchJson('https://openrouter.ai/api/v1/chat/completions', {
    method: 'POST', timeoutMs: 180000, retries: 1,
    headers: { Authorization: `Bearer ${requireKey('OPENROUTER')}`, 'HTTP-Referer': 'https://github.com/ArjunDivecha/curate-my-world', 'X-Title': 'Curate My World Discovery' },
    body: { model: await latestModel(alias), max_tokens: maxTokens, response_format: { type: 'json_object' },
      messages: [{ role: 'system', content: system }, { role: 'user', content: user }] },
  });
  usage.calls++; usage.promptTokens += raw?.usage?.prompt_tokens || 0; usage.completionTokens += raw?.usage?.completion_tokens || 0;
  const text = raw?.choices?.[0]?.message?.content;
  const m = typeof text === 'string' ? text.match(/\{[\s\S]*\}/) : null;
  if (!m) throw new Error('model returned no JSON object');
  return JSON.parse(m[0]);
}

/** Ask for a JSON object. Tries the primary model, then the fallback. Throws if both fail (fail is fail). */
export async function chatJson({ system, user, maxTokens = 6000 }) {
  try { return await once(ALIASES.primary, system, user, maxTokens); } catch (first) {
    try { return await once(ALIASES.fallback, system, user, maxTokens); } catch (second) {
      usage.failures++;
      throw new Error(`LLM failed on both models: ${String(first.message).slice(0, 150)} | ${String(second.message).slice(0, 150)}`);
    }
  }
}
