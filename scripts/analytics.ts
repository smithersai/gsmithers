#!/usr/bin/env bun
/**
 * analytics — CLI for viewing gstack skill usage statistics.
 *
 * Reads ~/.gstack/analytics/skill-usage.jsonl and displays:
 *   - Top skills by invocation count
 *   - Per-repo skill breakdown
 *   - Safety hook fire events
 *
 * Usage:
 *   bun run scripts/analytics.ts [--period 7d|30d|all]
 */

import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';

export interface AnalyticsEvent {
  skill: string;
  ts: string;
  repo?: string;
  _repo_slug?: string;
  event?: string;
  event_type?: string;
  event_id?: string;
  session?: string;
  session_id?: string;
  duration_s?: number | string | null;
  outcome?: string;
  pattern?: string;
}

const STATE_DIR = process.env.GSTACK_STATE_DIR || path.join(os.homedir(), '.gstack');
const ANALYTICS_FILE = path.join(STATE_DIR, 'analytics', 'skill-usage.jsonl');

function repoName(event: AnalyticsEvent): string {
  for (const name of [event.repo, event._repo_slug]) {
    if (typeof name === 'string' && name.trim()) return name.trim();
  }
  return 'unknown';
}

function durationSeconds(event: AnalyticsEvent): number | null {
  const value = event.duration_s;
  if (typeof value !== 'number' && !(typeof value === 'string' && /^\d+$/.test(value))) return null;
  const seconds = Number(value);
  return seconds >= 0 && seconds <= 86400 ? seconds : null;
}

/**
 * Old skills wrote a start without a session, an inline completion with
 * "session", and a structured completion with "session_id". Pair starts by
 * skill and start time, preserving standalone historical activations. Do this
 * before date filtering so a run spanning the cutoff only counts once.
 */
export function parseJSONL(content: string): AnalyticsEvent[] {
  const events: AnalyticsEvent[] = [];
  const starts = new Map<string, AnalyticsEvent[]>();
  const sessions = new Map<string, AnalyticsEvent>();
  const ids = new Set<string>();
  const superseded = new Set<AnalyticsEvent>();

  for (const line of content.split('\n')) {
    if (!line.trim()) continue;
    let event: AnalyticsEvent;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof event?.ts !== 'string' || !Number.isFinite(Date.parse(event.ts))) continue;
    if (typeof event.skill !== 'string' || !event.skill.trim() || event.skill === '_pending_finalize') continue;
    if (event.event === 'hook_fire') {
      if (typeof event.pattern === 'string') events.push(event);
      continue;
    }
    // Upgrade events, resource counters and diagnostic records are not runs.
    if (event.event && event.event !== 'completed') continue;
    if (event.event_type && event.event_type !== 'skill_run') continue;
    if (event.event_id) {
      if (ids.has(event.event_id)) continue;
      ids.add(event.event_id);
    }

    const second = Math.floor(Date.parse(event.ts) / 1000);
    const session = typeof event.session_id === 'string' ? event.session_id :
      typeof event.session === 'string' ? event.session : '';
    if (!event.event_type && !event.outcome && !event.event) {
      const key = `${event.skill}:${second}`;
      if (!starts.has(key)) starts.set(key, []);
      starts.get(key)!.push(event);
    } else {
      const key = session && `${event.skill}:${session}`;
      const last = events.at(-1);
      // Older epilogues run in a separate shell could lose both shell variables.
      // Without a session key, only combine adjacent inline/structured pairs.
      const adjacent = last?.skill === event.skill && last.session === '' && !last.event_type
        && event.session_id === '' && event.event_type === 'skill_run' && last.outcome === event.outcome
        && Math.abs(Date.parse(last.ts) - Date.parse(event.ts)) <= 2000;
      const previous = key ? sessions.get(key) : adjacent ? last : undefined;
      if (previous && !(previous.event_id && event.event_id)) {
        // Prefer the structured completion over the old inline duplicate.
        if (previous.event_type && !event.event_type) continue;
        if (repoName(event) === 'unknown') event.repo = repoName(previous);
        superseded.add(previous);
      } else if (!event.event_id) {
        const epoch = session && /^\d+-(\d{10})$/.exec(session)?.[1];
        const duration = durationSeconds(event);
        let start = epoch ? Number(epoch) : second - (duration ?? 0);
        if (!epoch && duration === null && event.session === '' && last?.skill === event.skill &&
            !last.outcome && !last.event && !last.event_type) {
          const candidate = Math.floor(Date.parse(last.ts) / 1000);
          if (candidate <= second && second - candidate <= 86400) start = candidate;
        }
        // The preamble captured its clock just before writing the start line.
        const match = starts.get(`${event.skill}:${start}`)?.pop()
          ?? starts.get(`${event.skill}:${start + 1}`)?.pop();
        if (match) {
          if (repoName(event) === 'unknown') event.repo = repoName(match);
          superseded.add(match);
        }
      }
      if (key) sessions.set(key, event);
    }
    events.push(event);
  }
  return events.filter(event => !superseded.has(event));
}

/**
 * /retro aligns day and week windows with local midnight.
 */
export function filterByPeriod(events: AnalyticsEvent[], period: string, retro = false): AnalyticsEvent[] {
  if (period === 'all') return events;

  const match = period.match(/^(\d+)([dhw])$/);
  if (!match) return events;

  const units = Number(match[1]);
  const days = units * (match[2] === 'w' ? 7 : 1);
  const hours = match[2] === 'h' ? units : days * 24;
  const cutoff = new Date(Date.now() - hours * 60 * 60 * 1000);
  if (retro && match[2] !== 'h') {
    cutoff.setTime(Date.now());
    cutoff.setHours(0, 0, 0, 0);
    cutoff.setDate(cutoff.getDate() - days);
  }

  return events.filter(e => {
    const d = new Date(e.ts);
    return !isNaN(d.getTime()) && d >= cutoff;
  });
}

/**
 * Format a report string from a list of events.
 */
export function formatReport(events: AnalyticsEvent[], period: string = 'all'): string {
  const skillEvents = events.filter(e => e.event !== 'hook_fire');
  const hookEvents = events.filter(e => e.event === 'hook_fire');

  const lines: string[] = [];
  lines.push('gstack skill usage analytics');
  lines.push('\u2550'.repeat(39));
  lines.push('');

  lines.push(`Period: ${periodLabel(period)}`);

  // Top Skills
  const skillCounts = new Map<string, number>();
  for (const e of skillEvents) {
    skillCounts.set(e.skill, (skillCounts.get(e.skill) || 0) + 1);
  }

  if (skillCounts.size > 0) {
    lines.push('');
    lines.push('Top Skills');

    const sorted = [...skillCounts.entries()].sort((a, b) => b[1] - a[1]);
    for (const [name, count] of sorted) {
      const label = `/${name}`;
      const suffix = `${count} invocation${count === 1 ? '' : 's'}`;
      const dotLen = Math.max(2, 25 - label.length - suffix.length);
      const dots = ' ' + '.'.repeat(dotLen) + ' ';
      lines.push(`  ${label}${dots}${suffix}`);
    }
  }

  // By Repo
  const repoSkills = new Map<string, Map<string, number>>();
  for (const e of skillEvents) {
    const repo = repoName(e);
    if (!repoSkills.has(repo)) repoSkills.set(repo, new Map());
    const m = repoSkills.get(repo)!;
    m.set(e.skill, (m.get(e.skill) || 0) + 1);
  }

  if (repoSkills.size > 0) {
    lines.push('');
    lines.push('By Repo');

    const sortedRepos = [...repoSkills.entries()].sort((a, b) => a[0].localeCompare(b[0]));
    for (const [repo, skills] of sortedRepos) {
      const parts = [...skills.entries()]
        .sort((a, b) => b[1] - a[1])
        .map(([s, c]) => `${s}(${c})`);
      lines.push(`  ${repo}: ${parts.join(' ')}`);
    }
  }

  // Safety Hook Events
  const hookCounts = new Map<string, number>();
  for (const e of hookEvents) {
    if (e.pattern) {
      hookCounts.set(e.pattern, (hookCounts.get(e.pattern) || 0) + 1);
    }
  }

  if (hookCounts.size > 0) {
    lines.push('');
    lines.push('Safety Hook Events');

    const sortedHooks = [...hookCounts.entries()].sort((a, b) => b[1] - a[1]);
    for (const [pattern, count] of sortedHooks) {
      const suffix = `${count} fire${count === 1 ? '' : 's'}`;
      const dotLen = Math.max(2, 25 - pattern.length - suffix.length);
      const dots = ' ' + '.'.repeat(dotLen) + ' ';
      lines.push(`  ${pattern}${dots}${suffix}`);
    }
  }

  // Total
  const totalSkills = skillEvents.length;
  const totalHooks = hookEvents.length;
  lines.push('');
  lines.push(`Total: ${totalSkills} skill invocation${totalSkills === 1 ? '' : 's'}, ${totalHooks} hook fire${totalHooks === 1 ? '' : 's'}`);

  return lines.join('\n');
}

function periodLabel(period: string): string {
  if (period === 'all') return 'all time';
  const unit = period.endsWith('w') ? 'weeks' : period.endsWith('h') ? 'hours' : 'days';
  return `last ${period.slice(0, -1)} ${unit}`;
}

function durationLabel(seconds: number): string {
  const minutes = Math.floor(seconds / 60);
  if (minutes >= 60) return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
  return minutes ? `${minutes}m` : `${Math.round(seconds)}s`;
}

function dashboard(events: AnalyticsEvent[], period: string, summary: boolean): string {
  const runs = events.filter(e => e.event !== 'hook_fire');
  const groups = new Map<string, { count: number; seconds: number; timed: number }>();
  let total = 0;
  for (const run of runs) {
    const group = groups.get(run.skill) ?? { count: 0, seconds: 0, timed: 0 };
    group.count++;
    const seconds = durationSeconds(run);
    if (seconds !== null) {
      group.seconds += seconds;
      group.timed++;
      total += seconds;
    }
    groups.set(run.skill, group);
  }
  const sorted = [...groups].sort((a, b) => b[1].count - a[1].count);
  if (summary) {
    const hooks = events.length - runs.length;
    const skills = sorted.map(([skill, group]) => `/${skill}(${group.count})`).join(' ');
    return [skills, `${hooks} safety hook fire${hooks === 1 ? '' : 's'}`].filter(Boolean).join(' · ');
  }

  const heading = `gstack usage (${periodLabel(period)})`;
  if (!runs.length) return `${heading} — no skill runs found`;
  const lines = [heading, '━'.repeat(40)];
  for (const [skill, group] of sorted) {
    const bar = '█'.repeat(Math.max(1, Math.floor(group.count * 20 / sorted[0][1].count)));
    const average = group.timed ? durationLabel(group.seconds / group.timed) : 'n/a';
    lines.push(`  /${skill.padEnd(20)} ${bar}  ${group.count} runs  (avg ${average})`);
  }
  // Old start-only rows have no outcome. Never infer success from missing data.
  const successes = runs.filter(e => e.outcome === 'success').length;
  const errors = runs.filter(e => e.outcome === 'error').length;
  const known = successes + errors + runs.filter(e => e.outcome === 'abort').length;
  const rate = known ? `${Math.floor(successes * 100 / known)}%` : 'n/a';
  lines.push('', `Success rate: ${rate} | Errors: ${errors} | Total time: ${durationLabel(total)}`);
  lines.push(`Events: ${runs.length} skill runs`);
  return lines.join('\n');
}

function main() {
  // Parse --period flag
  let period = 'all';
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--period' && i + 1 < args.length) {
      period = args[i + 1];
      i++;
    }
  }

  const usage = args.includes('--dashboard');
  const summary = args.includes('--summary');
  if (!/^(all|\d+[dhw])$/.test(period)) period = usage ? '7d' : 'all';
  const events = fs.existsSync(ANALYTICS_FILE) ? parseJSONL(fs.readFileSync(ANALYTICS_FILE, 'utf-8')) : [];
  const filtered = filterByPeriod(events, period, summary);
  if (summary && !filtered.length) return;
  if (!events.length) {
    console.log(usage ? 'gstack usage — no data yet' : 'No analytics data found.');
    return;
  }
  console.log(usage ? dashboard(filtered, period, summary) : formatReport(filtered, period));
}

if (import.meta.main) {
  main();
}
