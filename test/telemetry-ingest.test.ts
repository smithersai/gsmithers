import { describe, expect, test } from 'bun:test';
import { ingest, type IngestSignal } from '../supabase/functions/telemetry-ingest/handler.ts';
import { MAX_PAYLOAD_BYTES } from '../supabase/functions/telemetry-ingest/contract.ts';

const secret = 'sensitive project name';
const sample = {
  event_id: crypto.randomUUID(), v: 1, ts: '2026-04-15T13:12:04Z',
  event_type: 'skill_run', skill: 'qa', os: 'linux', gstack_version: '1.0',
  outcome: 'error', error_message: secret, failed_step: secret, _branch: secret,
};

function post(body: BodyInit, headers?: HeadersInit) {
  return new Request('https://ingest.invalid/', { method: 'POST', body, headers });
}

async function check(request: Request, write: Parameters<typeof ingest>[1]) {
  const signals: IngestSignal[] = [];
  const response = await ingest(request, write, signal => { signals.push(signal); });
  expect(signals).toHaveLength(1);
  const [signal] = signals;
  expect(signal.status).toBe(response.status);
  expect(signal.durationMs).toBeGreaterThanOrEqual(0);
  expect(response.headers.get('cache-control')).toBe('no-store');
  const body = await response.json();
  for (const excluded of [secret, sample.event_id, sample.ts, sample.skill]) {
    expect(JSON.stringify([signal, body])).not.toContain(excluded);
  }
  return { response, body, signal };
}

describe('telemetry ingest', () => {
  test('filters each event before writing and separates replays from inserts', async () => {
    const installation_id = crypto.randomUUID();
    const community = { ...sample, event_id: crypto.randomUUID(), installation_id };
    const batch = [sample, null, { ...sample, v: 2 }, community, sample];
    let stored: unknown;
    const { body, signal } = await check(post(JSON.stringify(batch)), async rows => {
      stored = rows;
      return { data: 2, error: null };
    });
    expect(stored).toEqual([
      { v: 1, event_type: 'skill_run', ts: '2026-04-15T00:00:00Z', event_id: sample.event_id,
        os: 'unknown', gstack_version: 'unknown', outcome: 'unknown' },
      { v: 1, event_type: 'skill_run', ts: sample.ts, event_id: community.event_id, installation_id,
        skill: 'qa', os: 'linux', gstack_version: '1.0', outcome: 'error' },
      expect.objectContaining({ event_id: sample.event_id }),
    ]);
    expect(body).toEqual({ accepted: 3, inserted: 2, duplicates: 1, skipped: 2 });
    expect(signal).toEqual({ event: 'telemetry.ingest', status: 200, outcome: 'partial',
      durationMs: expect.any(Number), received: 5, inserted: 2, duplicates: 1, skipped: 2 });
  });

  test('a fully replayed batch is acknowledged and never counted as fresh inserts', async () => {
    const { body, signal } = await check(post(JSON.stringify(sample)), async () => ({ data: 0, error: null }));
    expect(body).toEqual({ accepted: 1, inserted: 0, duplicates: 1, skipped: 0 });
    expect(signal.outcome).toBe('ok');
  });

  test('accepts exactly the byte and batch limits and preserves legacy events', async () => {
    const legacy = { ...sample, event_id: undefined };
    const text = JSON.stringify(Array(100).fill(legacy)).padEnd(MAX_PAYLOAD_BYTES);
    let count = 0;
    const { body } = await check(post(text), async rows => {
      count = rows.filter(row => row.event_id === undefined).length;
      return { data: rows.length, error: null };
    });
    expect(count).toBe(100);
    expect(body.accepted).toBe(100);
  });

  test('rejects invalid and oversized input before any database work', async () => {
    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode('é'.repeat(MAX_PAYLOAD_BYTES / 2)));
        controller.enqueue(encoder.encode(' '));
        controller.close();
      },
    });
    const cases = [
      [new Request('https://ingest.invalid'), 405, 'method'],
      [post('[]', { 'content-length': String(MAX_PAYLOAD_BYTES + 1) }), 413, 'too_large'],
      [post(' '.repeat(MAX_PAYLOAD_BYTES + 1), { 'content-length': '2' }), 413, 'too_large'],
      [post(stream), 413, 'too_large'],
      [post('{'), 400, 'invalid'],
      [post(new Uint8Array([34, 255, 34])), 400, 'invalid'],
      [post(JSON.stringify(Array(101).fill(sample))), 400, 'batch_limit'],
      [post(JSON.stringify({ ...sample, ts: 'invalid' })), 200, 'skipped'],
      [post('[null,{}]'), 200, 'skipped'],
      [post('[]'), 200, 'skipped'],
    ] as const;
    let writes = 0;
    for (const [request, status, outcome] of cases) {
      const { response, signal } = await check(request, async () => {
        writes++;
        return { data: 0, error: null };
      });
      expect(response.status).toBe(status);
      expect(signal.outcome).toBe(outcome);
      if (status === 405) expect(response.headers.get('allow')).toBe('POST');
    }
    expect(writes).toBe(0);
  });

  test('database faults and impossible counts return sanitized retryable errors', async () => {
    for (const code of ['PT503', '42501', 'disconnect', -1, 2, 0.5, null, '1']) {
      const { signal, body } = await check(post(JSON.stringify(sample)), async () => {
        if (code === 'disconnect') throw new Error(secret);
        const error = code === 'PT503' || code === '42501' ? { code, message: secret } : null;
        return { data: code, error };
      });
      expect(signal.status).toBe(503);
      expect(signal.outcome).toBe(code === 'PT503' ? 'installation_failed' : 'insert_failed');
      expect(body).toEqual({ error: 'unavailable' });
    }
  });

  test('unavailable loggers cannot change a committed response', async () => {
    for (const logger of [
      () => { throw new Error(secret); },
      () => Promise.reject(new Error(secret)),
      () => new Promise<void>(() => {}),
    ]) {
      const response = await ingest(post(JSON.stringify(sample)), async () => ({ data: 1, error: null }), logger);
      expect(response.status).toBe(200);
      expect((await response.json()).inserted).toBe(1);
    }
  });
});
