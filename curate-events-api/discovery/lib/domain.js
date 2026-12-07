/**
 * discovery/lib/domain.js
 * Registrable-domain helper shared by dedupe (provenance), the trust gate and the registry adapter.
 * No file I/O. domainOf('https://www.eventbrite.com/e/1') -> 'eventbrite.com';
 * domainOf('https://sub.example.co.uk/x') -> 'example.co.uk'; unparseable input -> ''.
 */
// Public two-part suffixes where the registrable domain needs three labels. Not the whole
// public-suffix list: only the ones plausible for event pages.
const TWO_PART_SUFFIXES = new Set([
  'co.uk', 'org.uk', 'ac.uk', 'gov.uk', 'me.uk', 'com.au', 'org.au', 'net.au', 'edu.au', 'co.nz', 'org.nz',
  'co.jp', 'or.jp', 'ne.jp', 'ac.jp', 'com.br', 'org.br', 'com.mx', 'co.in', 'org.in', 'com.cn', 'com.hk', 'com.sg', 'co.za', 'com.tr',
]);

/** @param {string} url @returns {string} registrable domain, lower case, or '' */
export function domainOf(url) {
  if (typeof url !== 'string' || !url.trim()) return '';
  let host;
  try { host = new URL(url.trim()).hostname; } catch { return ''; }
  host = host.toLowerCase().replace(/\.$/, '').replace(/^www\./, '');
  if (!host || !host.includes('.') && host !== 'localhost') return '';
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(':')) return host;   // IP address: keep whole
  const labels = host.split('.');
  if (labels.length <= 2) return host;
  const lastTwo = labels.slice(-2).join('.');
  return TWO_PART_SUFFIXES.has(lastTwo) ? labels.slice(-3).join('.') : lastTwo;
}
