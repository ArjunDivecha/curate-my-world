// Tests for src/clients/DiscoveryClient.js (snapshot reader used by the all-categories precompute).
// Reads no project data; writes a temporary snapshot under the OS temp directory.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { DiscoveryClient } from '../src/clients/DiscoveryClient.js';

const ev = (title, startDate, extra = {}) => ({ id: title, title, category: 'music', startDate, description: '', ...extra });
function client(events) {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'disc-')), 'snap.json');
  fs.writeFileSync(f, JSON.stringify({ events }));
  return new DiscoveryClient(f);
}

test('adds new events, skips ones the bucket already lists, other categories and out-of-range dates', () => {
  const c = client([
    ev('Kronos Quartet Winter Concert', '2026-12-10T19:30:00'),
    ev('Brand New Jazz Night', '2026-12-10T20:00:00'),
    ev('Old Show Last Week', '2026-12-01T20:00:00'),
    ev('Far Future Festival Day', '2027-02-01T20:00:00'),
    ev('Art Opening Reception', '2026-12-10T18:00:00', { category: 'art' }),
  ]);
  const existing = [{ title: 'Kronos Quartet: Winter Concert', startDate: '2026-12-10T19:30:00-08:00' }];
  const out = c.addTo('music', existing, { today: '2026-12-08' });
  assert.deepEqual(out.map((e) => e.title), ['Kronos Quartet: Winter Concert', 'Brand New Jazz Night']);
});

test('a run still on is shown today; a finished run is not', () => {
  const c = client([
    ev('Alice in Wonderland Panto', '2026-12-07T00:00:00', { description: 'Runs through 2026-12-27.' }),
    ev('Closed Already Show', '2026-12-05T00:00:00', { description: 'Runs through 2026-12-07.' }),
  ]);
  const out = c.addTo('music', [], { today: '2026-12-08' });
  assert.equal(out.length, 1);
  assert.equal(out[0].startDate, '2026-12-08T00:00:00');
});

test('blacklist is applied and a missing snapshot adds nothing', () => {
  const c = client([ev('Blocked Event Title', '2026-12-10T19:00:00'), ev('Fine Event Title', '2026-12-10T19:00:00')]);
  const out = c.addTo('music', [], { today: '2026-12-08', blacklist: (l) => l.filter((e) => !e.title.startsWith('Blocked')) });
  assert.deepEqual(out.map((e) => e.title), ['Fine Event Title']);
  assert.deepEqual(new DiscoveryClient('/nonexistent/snap.json').addTo('music', [{ title: 'x' }], { today: '2026-12-08' }), [{ title: 'x' }]);
});
