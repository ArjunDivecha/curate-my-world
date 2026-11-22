/**
 * Safe scheduler diagnostics for daily venue updates. Never include raw
 * scrape exceptions (which can contain URLs, headers or provider output).
 */
function category(error) {
  if (typeof error !== 'string') return 'unknown';
  if (/timeout|timed out|ETIMEDOUT/i.test(error)) return 'timeout';
  if (/ENOTFOUND|EAI_AGAIN|DNS/i.test(error)) return 'dns';
  if (/certificate|\bTLS\b|\bSSL\b/i.test(error)) return 'tls';
  const http = error.match(/\bHTTP(?:\/\d(?:\.\d)?)?\s+([45]\d\d)\b/i);
  if (http) return `http_${http[1]}`;
  if (/ECONNRESET|ECONNREFUSED|connection closed|fetch failed/i.test(error)) return 'connection';
  return 'other';
}

export function dailyUpdateDiagnostic(summary, failures) {
  return {
    kind: 'daily-update-result',
    status: summary.status,
    failureCount: summary.failureCount ?? null,
    fullScrapeOk: summary.fullRun?.ok ?? null,
    allCategoriesOk: summary.allCategories?.success ?? null,
    aggregatorIntelOk: summary.aggregatorIntel?.success ?? null,
    outstanding: failures.slice(0, 25).flatMap(({ domain, status, error }) =>
      typeof domain === 'string' && /^[a-z0-9.-]{1,253}$/i.test(domain)
        && ['error', 'empty_page', 'empty_page_preserved'].includes(status)
        ? [{ domain, status, category: category(error) }]
        : []
    ),
  };
}

export function scheduledUpdateLog(code, signal, diagnostic) {
  if (code !== 0) {
    return { level: 'error', message: 'Scheduled daily update failed',
      detail: { ...diagnostic, exitCode: code, signal } };
  }
  if (diagnostic?.status === 'success') {
    return { level: 'info', message: 'Scheduled daily update completed successfully', detail: diagnostic };
  }
  if (diagnostic?.status === 'partial_success') {
    return { level: 'warn', message: 'Scheduled daily update partially succeeded', detail: diagnostic };
  }
  return { level: 'warn', message: 'Scheduled daily update exited without a verified result',
    detail: { ...diagnostic, exitCode: code, signal } };
}
