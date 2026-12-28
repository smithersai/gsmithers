import { expect, test } from 'bun:test';
import { updateCheck } from '../supabase/functions/update-check/handler.ts';

const url = 'https://checks.invalid/';
const version = '1.1.3.0';
const valid = JSON.stringify({ version, os: 'linux', id: 'private' });
function post(body: string) {
  return new Request(url, { method: 'POST', body });
}

test('plain version reads produce no ping and record no telemetry', async () => {
  let called = false;
  const result = await updateCheck(new Request(url), version,
    async () => { called = true; return { error: null }; }, () => { called = true; });
  expect(await result.text()).toBe(version);
  expect(called).toBe(false);
});

test('community update checks preserve the version even on rejected writes or invalid payloads', async () => {
  for (const [body, outcome] of [
    ['{', 'invalid'], ['null', 'invalid'], [' '.repeat(1025), 'too_large'],
    [JSON.stringify({ version: {}, os: 'linux' }), 'invalid'],
    [JSON.stringify({ version, os: 'private text' }), 'invalid'],
    [valid, 'recorded'], [valid, 'write_failed'], [valid, 'disconnect'],
  ]) {
    const rows: unknown[] = [];
    const logs: unknown[] = [];
    const result = await updateCheck(post(body), version, async row => {
      rows.push(row);
      if (outcome === 'disconnect') throw new Error('private');
      return { error: outcome === 'write_failed' ? 'private' : null };
    }, event => { logs.push(event); throw new Error('private'); });
    expect(result.status).toBe(200);
    expect(await result.text()).toBe(version);
    expect(rows).toEqual(body === valid ? [{ gstack_version: version, os: 'linux' }] : []);
    expect(logs).toEqual([{
      event: 'telemetry.update_check', outcome: outcome === 'disconnect' ? 'write_failed' : outcome,
      durationMs: expect.any(Number),
    }]);
  }
});
