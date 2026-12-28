import { afterEach, beforeEach, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import {
  appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync,
  symlinkSync, utimesSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { sanitizeEvent } from '../supabase/functions/telemetry-ingest/contract.ts';

const sync = resolve(import.meta.dir, '../bin/gstack-telemetry-sync');
const event = {
  v: 1, event_id: 'b6356d00-af60-4654-8253-1da0c23ddc4a', event_type: 'skill_run',
  ts: '2026-03-12T04:56:11Z', skill: 'qa', gstack_version: '1.1.3.0', os: 'linux',
  arch: 'x86_64', duration_s: 132, outcome: 'error', error_class: 'timeout',
  used_browse: true, sessions: 3, session_id: '12345-1710756600',
  installation_id: 'a7d8c8a9-a628-4560-80ed-443dd592e364',
};
const line = (changes = {}) => JSON.stringify({ ...event, ...changes }) + '\n';

let home: string, analytics: string, log: string, calls: string, rate: string;
let env: Record<string, string>;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'gstack-sync-'));
  const bin = join(home, 'bin');
  analytics = join(home, 'state/analytics');
  log = join(analytics, 'skill-usage.jsonl');
  calls = join(home, 'calls');
  rate = join(analytics, '.last-sync-time');
  mkdirSync(bin);
  mkdirSync(analytics, { recursive: true });

  // No inherited configuration, credentials or transport, even if the fake curl is missing.
  env = {
    HOME: home, GSTACK_DIR: home, GSTACK_STATE_DIR: join(home, 'state'), PATH: bin,
    GSTACK_SUPABASE_URL: 'https://telemetry.invalid', TIER: 'community', SYNC: sync,
    CONFIG_EXIT: '0',
  };
  symlinkSync('/bin/bash', join(bin, 'bash'));
  symlinkSync('/usr/bin/dirname', join(bin, 'dirname'));
  symlinkSync(process.execPath, join(bin, 'bun'));
  writeFileSync(join(bin, 'gstack-config'), `#!/bin/sh
[ "$1 $2" = "get telemetry" ] || exit 1
echo "$TIER"
exit "$CONFIG_EXIT"
`, { mode: 0o700 });
  writeFileSync(join(bin, 'curl'), `#!/usr/bin/env bun
const args = process.argv.slice(2);
if (!args.includes("https://telemetry.invalid/functions/v1/telemetry-ingest")) process.exit(1);
const body = await Bun.stdin.text();
const events = JSON.parse(body);
require('node:fs').appendFileSync(process.env.HOME + '/calls', body + "\\n");
if (process.env.REENTER) {
  require('node:fs').rmSync(process.env.GSTACK_STATE_DIR + '/analytics/.last-sync-time', { force: true });
  require('node:child_process').execFileSync(process.env.SYNC, [], {
    env: { ...process.env, REENTER: '' }, timeout: 2000
  });
}
const reply = process.env.REPLY ?? JSON.stringify({inserted: events.length});
const out = args.indexOf('-o');
if (out >= 0) require('node:fs').writeFileSync(args[out + 1], reply);
else process.stdout.write(reply);
process.stdout.write(process.env.HTTP ?? '200');
if (process.env.FAIL) {
  console.error('PRIVATE transport error');
  process.exit(28);
}
`, { mode: 0o700 });
});

afterEach(() => rmSync(home, { recursive: true, force: true }));

function run(changes: Record<string, string> = {}) {
  const result = spawnSync(sync, [], {
    cwd: home, env: { ...env, ...changes }, encoding: 'utf8', timeout: 5000,
  });
  expect(result.status).toBe(0);
  expect(result.stderr + result.stdout).toBe('');
}

function requests(): string[] {
  return existsSync(calls) ? readFileSync(calls, 'utf8').trimEnd().split('\n') : [];
}

function cursor() {
  const file = join(analytics, '.last-sync-line');
  return existsSync(file) ? Number(readFileSync(file, 'utf8')) : 0;
}

function status() {
  const body = readFileSync(join(analytics, '.last-sync-status.json'), 'utf8');
  expect(body).not.toContain('PRIVATE');
  return JSON.parse(body);
}

function expire() {
  utimesSync(rate, new Date(0), new Date(0));
}

test('only explicit successful opt-ins authorize delivery', () => {
  writeFileSync(log, line());
  for (const TIER of ['', 'off', 'other', 'Anonymous', 'community ']) run({ TIER });
  run({ CONFIG_EXIT: '1' });
  run({ GSTACK_SUPABASE_URL: '' });
  expect(requests()).toEqual([]);
  expect(cursor()).toBe(0);
  expect(existsSync(rate)).toBe(false);
});

test('community projects only the schema, including an optional event receipt', () => {
  const privateFields = {
    _repo_slug: 'PRIVATE', _branch: 'PRIVATE', error_message: 'a "PRIVATE" error',
    repo: 'PRIVATE', failed_step: 'PRIVATE', source: 'PRIVATE', extra: { detail: 'PRIVATE' },
  };
  const input = JSON.stringify({ ...privateFields, ...event }).replaceAll('":', '": ') + '\n';
  writeFileSync(log, input);
  run();
  expect(JSON.parse(requests()[0])).toEqual([event]);
  expect(readFileSync(log, 'utf8')).toBe(input);
  expect(cursor()).toBe(1);
  expect(status()).toMatchObject({ status: 'sent', sent: 1, skipped: 0 });
});

test('cursor follows complete physical lines through malformed, legacy and partial writes', () => {
  const bad = '\n{bad\n{"skill":"old","ts":"yesterday"}\n' + line({ v: true }) +
    line({ ts: '2026-02-31T00:00:00Z' }) + line({ event_type: 'other' }) +
    'x'.repeat(250_000) + '\n';
  writeFileSync(log, bad + line() + 'null\n' + line({ skill: 'next' }).trimEnd());
  run();
  expect(JSON.parse(requests()[0])).toEqual([event]);
  expect(cursor()).toBe(9);
  expect(status()).toMatchObject({ sent: 1, skipped: 8 });
  appendFileSync(log, '\n');
  run();
  expect(requests()).toHaveLength(1);
  expire();
  run();
  expect(JSON.parse(requests()[1])).toEqual([{ ...event, skill: 'next' }]);
  expect(cursor()).toBe(10);
});

test('skip-only input advances without a request or consuming an unfinished final record', () => {
  writeFileSync(log, '[]\nnull\n' + line().trimEnd());
  run();
  expect(cursor()).toBe(2);
  expect(requests()).toEqual([]);
  appendFileSync(log, '\n');
  run();
  expect(cursor()).toBe(3);
  expect(requests()).toHaveLength(1);
});

test('a stale cursor after truncation cannot hide later appends', () => {
  writeFileSync(join(analytics, '.last-sync-line'), '123\n');
  writeFileSync(log, line().trimEnd());
  run();
  expect(cursor()).toBe(0);
  appendFileSync(log, '\n');
  run();
  expect(cursor()).toBe(1);
});

test('rejects partial, malformed and failed acknowledgements without skipping records', () => {
  writeFileSync(log, line() + 'bad\n' + line({ skill: 'ship' }));
  for (const fault of [
    { REPLY: '{"inserted":1}' }, { REPLY: '{"inserted":"2"}' },
    { REPLY: '{"inserted":3}' }, { REPLY: '{"inserted":2,"error":"PRIVATE"}' },
    { REPLY: 'PRIVATE {"inserted":2}' }, { FAIL: '1' }, { HTTP: '429' },
  ]) {
    run(fault);
    expect(status()).toMatchObject({ status: 'failed', sent: 0, attempted: 2 });
    expect(cursor()).toBe(0);
    expire();
  }
  run({ REPLY: '{"inserted":2,"upsertErrors":1}' });
  expect(cursor()).toBe(3);
  expect(status()).toMatchObject({ status: 'warning', sent: 2, upsert_errors: 1 });
  expect(new Set(requests()).size).toBe(1);
});

test('a stale lock recovers, but overlapping attempts never post the pending batch twice', () => {
  writeFileSync(log, line());
  const lock = join(analytics, '.sync.lock');
  mkdirSync(lock);
  const active = join(lock, String(process.pid));
  writeFileSync(active, '');
  utimesSync(lock, new Date(0), new Date(0));
  run();
  expect(requests()).toHaveLength(0);
  rmSync(active);
  const exited = spawnSync('/bin/bash', ['-c', 'exit 0'], { cwd: home, env });
  writeFileSync(join(lock, String(exited.pid)), '');
  utimesSync(lock, new Date(0), new Date(0));
  run({ REENTER: '1' });
  expect(requests()).toHaveLength(1);
  expect(cursor()).toBe(1);
  expect(existsSync(lock)).toBe(false);
});

test('sanitizing twice preserves both wire formats and discards legacy sentinel runs', () => {
  expect(sanitizeEvent({ ...event, skill: '_pending_finalize' }, true)).toBeNull();
  for (const community of [true, false]) {
    const wire = sanitizeEvent(event, community);
    expect(sanitizeEvent(wire, true)).toEqual(wire);
    expect(sanitizeEvent({ ...event, event_id: event.installation_id }, community)?.event_id).toBeUndefined();
  }
});

test('anonymous sends only day, event type and receipt even after downgrading', () => {
  writeFileSync(log, line({ error_message: 'PRIVATE' }) + line({ event_id: undefined }));
  run({ TIER: 'anonymous' });
  const counter = {
    v: 1, ts: '2026-03-12T00:00:00Z', event_type: 'skill_run',
    gstack_version: 'unknown', os: 'unknown', outcome: 'unknown',
  };
  expect(JSON.parse(requests()[0])).toEqual([{ ...counter, event_id: event.event_id }, counter]);
  expect(cursor()).toBe(2);
});

test('community cannot promote queued anonymous or invalid-installation events', () => {
  writeFileSync(log, line({ installation_id: null }) + line({ installation_id: 'PRIVATE' }));
  run();
  for (const record of JSON.parse(requests()[0])) {
    expect(record).toEqual({
      v: 1, ts: '2026-03-12T00:00:00Z', event_type: 'skill_run', event_id: event.event_id,
      gstack_version: 'unknown', os: 'unknown', outcome: 'unknown',
    });
  }
  expect(cursor()).toBe(2);
});

test('invalid optional fields never serialize local text or coerce nested objects', () => {
  writeFileSync(log, line({
    session_id: 'PRIVATE', event_id: 'PRIVATE', error_class: 'PRIVATE',
    skill: { value: 'PRIVATE' }, arch: ['PRIVATE'], os: 'PRIVATE', gstack_version: 'PRIVATE',
    duration_s: '10', used_browse: 1, sessions: -1,
  }) + line({ outcome: ['success'] }) + line({ os: true }) + line({ gstack_version: {} }));
  run();
  expect(JSON.parse(requests()[0])).toEqual([{
    v: 1, ts: event.ts, event_type: 'skill_run', outcome: 'error',
    gstack_version: 'unknown', os: 'unknown', installation_id: event.installation_id,
  }]);
  expect(cursor()).toBe(4);
  expect(status().skipped).toBe(3);
});

test('accepts deduplicated receipts only when the entire batch was acknowledged', () => {
  writeFileSync(log, line() + line({ skill: 'ship' }));
  run({ REPLY: '{"accepted":1,"inserted":1,"duplicates":0,"skipped":1}' });
  expect(cursor()).toBe(0);
  expect(status().reason).toBe('ack');
  expire();
  run({ REPLY: '{"accepted":2,"inserted":0,"duplicates":2,"skipped":0}' });
  expect(cursor()).toBe(2);
  expect(status()).toMatchObject({ sent: 2, inserted: 0, duplicates: 2 });
  expect(requests()[0]).toBe(requests()[1]);
});

test('batches at 100 records without counting legacy lines against the limit', () => {
  writeFileSync(log, ('{}\n' + line()).repeat(101));
  run();
  expect(JSON.parse(requests()[0])).toHaveLength(100);
  expect(cursor()).toBe(200);
  expire();
  run();
  expect(JSON.parse(requests()[1])).toHaveLength(1);
  expect(cursor()).toBe(202);
});

test('counts serialized UTF-8 bytes including brackets and resumes at the first unsent record', () => {
  const wide = {
    event_type: 'upgrade_completed', ts: '2026-03-12T04:56:11.123Z',
    skill: 'a'.repeat(50), gstack_version: '10001.10000.1000.113', os: 'windows_nt',
    arch: 'aarch64', duration_s: 1.2345678901234567e-10, outcome: 'unknown',
    error_class: 'authentication_error', used_browse: false, sessions: 2147483647,
    session_id: '12345678-1234-4523-8749-123456789012', source: '🦉'.repeat(500),
  };
  writeFileSync(log, line(wide).repeat(99) + 'bad\n' + line({ ...wide, skill: 'b'.repeat(50) }));
  run();
  expect(Buffer.byteLength(requests()[0])).toBeLessThanOrEqual(50_000);
  expect(JSON.parse(requests()[0])).toHaveLength(99);
  expect(cursor()).toBe(100);
  expire();
  run();
  expect(JSON.parse(requests()[1])[0].skill).toBe('b'.repeat(50));
  expect(cursor()).toBe(101);
});

test('consent changed during scan leaves the whole batch eligible for re-projection', () => {
  writeFileSync(log, line());
  writeFileSync(join(home, 'bin/gstack-config'), '#!/bin/bash\n' +
    'if [ -e "$HOME/first" ]; then echo "$NEXT"; exit "$CODE"; fi\n' +
    'echo started > "$HOME/first"\necho community\n');
  for (const [NEXT, CODE] of [['off', '0'], ['anonymous', '0'], ['community', '1']]) {
    run({ NEXT, CODE });
    expect(requests()).toEqual([]);
    expect(cursor()).toBe(0);
    expect(existsSync(rate)).toBe(false);
    rmSync(join(home, 'first'));
  }
  run({ NEXT: 'community', CODE: '0' });
  expect(requests()).toHaveLength(1);
});
