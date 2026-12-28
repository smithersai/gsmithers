// Invoked by gstack-telemetry-sync. Never send raw JSONL or persist a response body.
import { spawnSync } from 'node:child_process';
import {
  createReadStream, existsSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmdirSync,
  statSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import {
  MAX_BATCH_SIZE, MAX_PAYLOAD_BYTES, sanitizeEvent,
} from '../supabase/functions/telemetry-ingest/contract.ts';

const [dir, tier, config] = process.argv.slice(2);
const url = process.env.GSTACK_SUPABASE_URL;
if (!dir || !config || !url || (tier !== 'community' && tier !== 'anonymous')) process.exit(0);

const log = join(dir, 'skill-usage.jsonl');
const cursorFile = join(dir, '.last-sync-line');
const rateFile = join(dir, '.last-sync-time');
const statusFile = join(dir, '.last-sync-status.json');
const lock = join(dir, '.sync.lock');
const interval = 5 * 60_000;
const maxLine = 64 * 1024; // Logger records are a few KB at most.

function replace(file: string, value: string) {
  const temp = file + '.' + crypto.randomUUID();
  writeFileSync(temp, value + '\n', { flag: 'wx', mode: 0o600 });
  try {
    renameSync(temp, file);
  } catch (error) {
    unlinkSync(temp);
    throw error;
  }
}

// Skip incomplete tails even when they contain parseable JSON. Drain oversized
// lines through their newline without concatenating them into memory.
async function* completeLines() {
  let pending = Buffer.alloc(0);
  let oversized = false;
  for await (const chunk of createReadStream(log, { highWaterMark: maxLine })) {
    const buffer = pending.length ? Buffer.concat([pending, chunk]) : chunk;
    let start = 0;
    for (let end = buffer.indexOf(10); end !== -1; end = buffer.indexOf(10, start)) {
      yield oversized || end - start > maxLine ? null : buffer.subarray(start, end);
      oversized = false;
      start = end + 1;
    }
    oversized ||= buffer.length - start > maxLine;
    pending = oversized ? Buffer.alloc(0) : buffer.subarray(start);
  }
}

async function readBatch(cursor: number) {
  const records: string[] = [];
  const utf8 = new TextDecoder('utf-8', { fatal: true });
  let physical = 0, next = cursor, bytes = 2; // brackets
  for await (const line of completeLines()) {
    if (++physical <= cursor) continue;
    let raw: unknown;
    try {
      raw = line && JSON.parse(utf8.decode(line));
    } catch {
      // Invalid UTF-8 and malformed JSON consume one complete source line.
    }
    const event = sanitizeEvent(raw, tier === 'community');
    if (event) {
      const record = JSON.stringify(event);
      const size = Buffer.byteLength(record) + (records.length ? 1 : 0);
      if (bytes + size > MAX_PAYLOAD_BYTES) break;
      records.push(record);
      bytes += size;
    }
    next = physical;
    if (records.length === MAX_BATCH_SIZE) break;
  }
  return { records, next, physical, skipped: next - cursor - records.length };
}

function deliver(records: string[]) {
  const count = records.length;
  const result = spawnSync('curl', [
    '-q', '-s', '--max-time', '10', '--max-filesize', '8192', '-w', '%{http_code}',
    '-H', 'Content-Type: application/json',
    '-H', 'apikey: ' + (process.env.GSTACK_SUPABASE_ANON_KEY ?? ''),
    '--data-binary', '@-', url + '/functions/v1/telemetry-ingest',
  ], {
    input: '[' + records.join(',') + ']', encoding: 'utf8', timeout: 12_000,
    maxBuffer: 8192 + 3, stdio: ['pipe', 'pipe', 'ignore'],
  });
  if (result.status !== 0 || result.error) return { reason: 'transport' };
  const http_status = Number(result.stdout.slice(-3));
  if (!Number.isInteger(http_status) || http_status < 100 || http_status > 599) return { reason: 'transport' };
  if (http_status < 200 || http_status >= 300) return { reason: 'http', http_status };

  // An incomplete acknowledgement cannot identify which physical lines
  // succeeded. Retry the entire batch with the same per-event receipts.
  try {
    const ack = JSON.parse(result.stdout.slice(0, -3));
    const valid = (n: unknown) => typeof n === 'number' && Number.isInteger(n) && n >= 0 && n <= count;
    if (ack && typeof ack === 'object' && !('error' in ack) && valid(ack.inserted)) {
      const { inserted, duplicates = count - inserted, skipped = 0, upsertErrors = 0 } = ack;
      const complete = 'accepted' in ack
        ? ack.accepted === count && ack.skipped === 0
        : inserted === count && skipped === 0;
      if (complete && valid(duplicates) && inserted + duplicates === count && valid(upsertErrors)) {
        return {
          reason: upsertErrors ? 'installations' : 'ok', http_status,
          inserted, duplicates, upsert_errors: upsertErrors,
        };
      }
    }
  } catch {
    // The response is untrusted. Keep only a fixed reason and numeric status.
  }
  return { reason: 'ack', http_status };
}

async function sync() {
  if (existsSync(rateFile) && Date.now() - statSync(rateFile).mtimeMs < interval) return;
  const saved = existsSync(cursorFile) && statSync(cursorFile).size <= 32 ? readFileSync(cursorFile, 'utf8').trim() : '';
  let cursor = /^\d+$/.test(saved) ? Number(saved) : 0;
  let batch = await readBatch(cursor);
  if (batch.physical < cursor) {
    // Truncated log. Reset even if the new file contains only a partial line.
    replace(cursorFile, '0');
    cursor = 0;
    batch = await readBatch(cursor);
  }
  const { records, next, skipped } = batch;
  if (next === cursor) return;
  const attempted = records.length;
  // A queue scan can outlive the consent under which it started. Rebuild
  // under the new tier on the next invocation, without moving the cursor.
  const current = spawnSync(config, ['get', 'telemetry'], {
    encoding: 'utf8', timeout: 2000, maxBuffer: 256, stdio: ['ignore', 'pipe', 'ignore'],
  });
  if (current.status !== 0 || current.stdout.replace(/\n+$/, '') !== tier) return;
  if (attempted) replace(rateFile, String(Date.now()));
  const result = attempted ? deliver(records) : { reason: 'malformed' };
  const delivered = result.reason === 'ok' || result.reason === 'installations';
  const status = !attempted ? 'skipped' : !delivered ? 'failed' :
    result.reason === 'installations' ? 'warning' : 'sent';
  if (delivered || !attempted) {
    replace(cursorFile, String(next));
    cursor = next;
  }
  replace(statusFile, JSON.stringify({
    at: new Date().toISOString(), status, ...result, attempted, sent: delivered ? attempted : 0, skipped, cursor,
  }));
}

const owner = String(process.pid);

function claim() {
  // Publish a nonempty directory atomically. A second rename cannot replace
  // it, even if two senders simultaneously find a stale lock.
  const staging = mkdtempSync(lock + '-');
  try {
    writeFileSync(join(staging, owner), '');
    if (existsSync(lock)) {
      if (Date.now() - statSync(lock).mtimeMs < interval) return false;
      const [previous] = readdirSync(lock);
      if (previous) {
        if (!/^[1-9]\d*$/.test(previous)) return false;
        // A large queue can still be scanning. Only recover a dead owner.
        try {
          process.kill(Number(previous), 0);
          return false;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ESRCH') return false;
        }
        unlinkSync(join(lock, previous));
      }
      rmdirSync(lock);
    }
    renameSync(staging, lock);
    return true;
  } catch {
    return false;
  } finally {
    if (existsSync(staging)) {
      unlinkSync(join(staging, owner));
      rmdirSync(staging);
    }
  }
}

if (claim()) {
  try {
    await sync();
  } catch {
    replace(statusFile, JSON.stringify({ at: new Date().toISOString(), status: 'failed', reason: 'local' }));
  } finally {
    unlinkSync(join(lock, owner));
    rmdirSync(lock);
  }
}
