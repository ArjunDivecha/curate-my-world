import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { dailyUpdateDiagnostic, scheduledUpdateLog } from '../src/utils/dailyUpdateDiagnostic.js';

test('bounded diagnostics classify partial success without leaking raw scraper errors', () => {
  const result = dailyUpdateDiagnostic({ status: 'partial_success', failureCount: 3 }, [
    { domain: 'venue.example', status: 'error', error: 'HTTP 503: https://vendor.example/?token=secret' },
    { domain: 'broken.example', status: 'error', error: 'getaddrinfo ENOTFOUND' },
    { domain: 'https://bad.example/?token=secret', status: 'error', error: 'raw secret' },
  ]);
  assert.equal(scheduledUpdateLog(0, null, result).level, 'warn');
  assert.equal(result.failureCount, 3);
  assert.deepEqual(result.outstanding.map(row => row.category), ['http_503', 'dns']);
  assert.doesNotMatch(JSON.stringify(result), /secret/);
});

test('only explicit successful result with exit 0 logs success', () => {
  assert.equal(scheduledUpdateLog(0, null).level, 'warn');
  assert.equal(scheduledUpdateLog(0, null, { status: 'success' }).level, 'info');
  assert.equal(scheduledUpdateLog(1, null, { status: 'success' }).level, 'error');
  assert.equal(scheduledUpdateLog(null, 'SIGTERM').level, 'error');
});

test('terminal IPC diagnostic arrives before close without forwarding raw output', async () => {
  const child = spawn(process.execPath, ['-e', [
    "console.log('raw child stdout');",
    "process.send({ kind: 'daily-update-result', status: 'partial_success' }, () => process.exit(0));",
  ].join(' ')], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  let diagnostic;
  child.on('message', message => { diagnostic = message; });
  const [code, signal] = await new Promise((resolve, reject) => {
    child.once('close', (...args) => resolve(args));
    child.once('error', reject);
  });
  assert.equal(scheduledUpdateLog(code, signal, diagnostic).message, 'Scheduled daily update partially succeeded');
});
