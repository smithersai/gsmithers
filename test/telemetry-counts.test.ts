import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { generateActivationTelemetry, generatePreamble } from '../scripts/resolvers/preamble';
import { HOST_PATHS } from '../scripts/resolvers/types';
import { getHostConfig } from '../hosts';

const root = join(import.meta.dir, '..');
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
let home: string;
let bin: string;
let log: string;

function stub(name: string, body = 'exit 0') {
  writeFileSync(join(bin, name), '#!/bin/bash\n' + body + '\n', { mode: 0o755 });
}

function fixture(host: 'claude' | 'codex' = 'claude') {
  bin = join(home, getHostConfig(host).globalRoot, 'bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, '../VERSION'), '1.2.3');
  // Only the logger is real. No background job can find a production sync program.
  copyFileSync(join(root, 'bin/gstack-telemetry-log'), join(bin, 'gstack-telemetry-log'));
  stub('gstack-config', 'if [ "$2" = telemetry ]; then echo "$TIER"; exit "${CONFIG_EXIT:-0}"; fi');
  stub('gstack-telemetry-sync', 'echo mock >> "$HOME/sync"');
  stub('git', 'case "$1" in branch) echo main ;; remote) echo https://example.invalid/team/project.git ;; esac');
  stub('curl', 'echo "$*" >> "$HOME/requests"; echo 1.2.3');
  for (const name of ['gstack-timeline-log', 'gstack-update-check', 'gstack-repo-mode', 'gstack-slug']) stub(name);

  const ctx = { host, paths: HOST_PATHS[host], tmplPath: 'qa/SKILL.md.tmpl', skillName: 'qa', preambleTier: 1 };
  const doc = generatePreamble(ctx);
  const bash = (section: string) => section.match(/```bash\n([\s\S]*?)```/)![1];
  const start = bash(doc);
  const finish = bash(doc.split('## Telemetry (run last)')[1])
    .replaceAll('SKILL_NAME', 'qa').replaceAll('OUTCOME', 'error').replaceAll('USED_BROWSE', 'true');
  return { start, finish, activate: generateActivationTelemetry({ ...ctx, skillName: 'guard' }) };
}

function run(script: string, tier = '', extra: Record<string, string> = {}, input = '') {
  return execFileSync('/bin/bash', ['-c', script], {
    cwd: home, encoding: 'utf8', input, timeout: 10000,
    env: {
      HOME: home, GSTACK_DIR: dirname(bin), GSTACK_STATE_DIR: join(home, '.gstack'),
      PATH: [bin, dirname(process.execPath), '/usr/bin', '/bin'].join(':'),
      TIER: tier, ROOT: root, ...extra,
    },
  }).trim();
}

function records() {
  return existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'gstack-counts-'));
  log = join(home, '.gstack/analytics/skill-usage.jsonl');
  mkdirSync(dirname(log), { recursive: true });
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

describe('generated skill telemetry', () => {
  for (const host of ['claude', 'codex'] as const) {
    test(`${host} writes one terminal event per failure after explicit consent`, () => {
      const { start, finish } = fixture(host);
      for (const tier of ['anonymous', 'community']) {
        run(`${start}\n${finish}`, tier);
      }
      const events = records();
      expect(events).toHaveLength(2);
      for (const event of events) {
        expect(event).toMatchObject({ event_type: 'skill_run', skill: 'qa', outcome: 'error', used_browse: true });
        expect(event.event_id).toMatch(uuid);
        expect(event.duration_s).toBeGreaterThanOrEqual(0);
      }
      expect(events[0].event_id).not.toBe(events[1].event_id);
      expect(events[0].installation_id).toBeNull();
      expect(events[1].installation_id).toMatch(uuid);
      expect(events[1].event_id).not.toBe(events[1].installation_id);
    }, 15000);
  }

  test('no start event, no implicit opt-in, no logging after consent changes', () => {
    const { start, finish, activate } = fixture();
    run(start, 'community');
    for (const tier of ['', 'off', 'invalid']) {
      run(`${finish}\n${activate}`, tier);
    }
    run(`${start}\nTIER=off\n${finish}`, 'community');
    run(finish, 'anonymous', { CONFIG_EXIT: '1' });
    expect(records()).toEqual([]);
    expect(existsSync(join(home, 'sync'))).toBe(false);
    run(activate, 'anonymous');
    expect(records().map(e => e.skill)).toEqual(['guard']);
  }, 20000);

  test('a fresh completion shell reads current consent without inventing a duration', () => {
    const { finish } = fixture('codex');
    run(finish, 'anonymous');
    expect(records()).toHaveLength(1);
    expect(records()[0].duration_s).toBeNull();
    rmSync(join(bin, 'gstack-telemetry-log'));
    run(finish, 'community');
    expect(records()).toHaveLength(1);
  });

  test('legacy pending marker flushes never create a synthetic skill run', () => {
    fixture();
    writeFileSync(join(dirname(log), '.pending-old'), JSON.stringify({
      skill: 'review', session_id: 'old', ts: new Date().toISOString(), gstack_version: '1.0.0',
    }));
    run('gstack-telemetry-log --skill _pending_finalize --session-id new', 'anonymous');
    expect(records().map(e => e.skill)).toEqual(['review']);
    expect(records()[0].event_id).toMatch(uuid);
  });
});

describe('local reports', () => {
  test('old shell restarts with empty session IDs preserve separate failed runs', () => {
    fixture();
    const rows = [0, 60].flatMap(offset => {
      const ts = new Date(Date.now() - offset * 1000).toISOString();
      const basic = { skill: 'qa', ts, outcome: 'error' };
      return [
        { skill: 'qa', ts: new Date(Date.parse(ts) - 10000).toISOString(), repo: 'demo' },
        { ...basic, session: '', duration_s: String(Math.floor(Date.parse(ts) / 1000)) },
        { ...basic, event_type: 'skill_run', session_id: '', duration_s: null },
      ];
    });
    writeFileSync(log, rows.map(row => JSON.stringify(row)).join('\n'));
    const usage = run('"$ROOT/bin/gstack-analytics" all');
    expect(usage).toContain('Events: 2 skill runs');
    expect(usage).toContain('Success rate: 0% | Errors: 2 | Total time: 0s');
  });

  test('old start and two completions count as one failure in both reports', () => {
    fixture();
    const ts = new Date().toISOString();
    const start = new Date(Date.parse(ts) - 12000).toISOString();
    const old = { skill: 'qa', ts, duration_s: '12', outcome: 'error', session: 'a' };
    const completion = { event_type: 'skill_run', ts, skill: 'ship', event_id: 'receipt', outcome: 'success' };
    const rows = [
      { skill: 'qa', ts: start, repo: 'project' }, old,
      { event_type: 'skill_run', skill: 'qa', ts, session_id: 'a', duration_s: 12, outcome: 'error' },
      completion, completion,
      { skill: 'review', ts, repo: null, _repo_slug: 'team-review' },
      { event: 'hook_fire', skill: 'freeze', ts, pattern: 'boundary_deny' },
      { event: 'resources_shown', skill: 'office-hours', ts },
      { event: 'codex_timeout', skill: 'codex', ts },
      { event_type: 'upgrade_prompted', skill: '', ts },
      { skill: '_pending_finalize', ts }, { ts }, { skill: 12, ts },
    ];
    writeFileSync(log, ['bad json', ...rows.map(row => JSON.stringify(row))].join('\n'));
    const report = run('bun "$ROOT/scripts/analytics.ts"');
    expect(report).toContain('Total: 3 skill invocations, 1 hook fire');
    expect(report).toContain('project: qa(1)');
    expect(report).toContain('team-review: review(1)');
    expect(report).toContain('unknown: ship(1)');
    for (const period of ['7d', 'all']) {
      const usage = run(`"$ROOT/bin/gstack-analytics" ${period}`);
      expect(usage).toContain('Events: 3 skill runs');
      expect(usage).toContain('Success rate: 50% | Errors: 1 | Total time: 12s');
    }
    expect(run('"$ROOT/bin/gstack-analytics" 24h --summary')).toBe('/qa(1) /ship(1) /review(1) · 1 safety hook fire');
  });
});

describe('other telemetry producers', () => {
  test('safety decisions always run, but hook and diagnostic logs require explicit consent', () => {
    fixture();
    writeFileSync(join(home, '.gstack/freeze-dir.txt'), join(home, 'inside'));
    for (const tier of ['', 'off', 'bogus', 'anonymous']) {
      const careful = run('bash "$ROOT/careful/bin/check-careful.sh"', tier, {}, '{"tool_input":{"command":"git reset --hard"}}');
      const freeze = run('bash "$ROOT/freeze/bin/check-freeze.sh"', tier, {}, '{"tool_input":{"file_path":"/outside"}}');
      expect(JSON.parse(careful).permissionDecision).toBe('ask');
      expect(JSON.parse(freeze).permissionDecision).toBe('deny');
      run('source "$ROOT/bin/gstack-codex-probe"; _TEL="$TIER"; _gstack_codex_log_event codex_timeout 10', tier);
    }
    expect(records().map(e => e.event)).toEqual(['hook_fire', 'hook_fire', 'codex_timeout']);
    expect(existsSync(join(home, 'sync'))).toBe(false);
  });

  test('only community consent includes OS and version in update checks', () => {
    fixture();
    for (const tier of ['', 'off', 'bogus', 'anonymous', 'community']) {
      run('bash "$ROOT/bin/gstack-update-check" --force', tier, {
        GSTACK_REMOTE_URL: 'mock://version', GSTACK_SUPABASE_URL: 'mock://example', GSTACK_SUPABASE_ANON_KEY: 'mock',
      });
    }
    const requests = readFileSync(join(home, 'requests'), 'utf8');
    expect(requests.match(/mock:\/\/version/g)).toHaveLength(5);
    expect(requests.match(/\/functions\/v1\/update-check/g)).toHaveLength(1);
  });
});
