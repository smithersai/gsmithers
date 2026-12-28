import type { SupabaseClient } from "@supabase/supabase-js";

import { reportSafely } from "../_shared/http.ts";

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const CACHE_MS = 60 * 60 * 1000;

function isCount(n: unknown): n is number {
  return typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
}

async function updateChecks(db: SupabaseClient, start: string, end: string) {
  const { count, error } = await db.from("update_checks")
    .select("*", { count: "exact", head: true })
    .gte("checked_at", start)
    .lt("checked_at", end);
  if (error || !isCount(count)) throw new Error("Missing update count");
  return count;
}

function top(counts: Map<string, number>, limit: number) {
  return [...counts]
    .sort(([a, n], [b, m]) => m - n || (a < b ? -1 : a > b ? 1 : 0))
    .slice(0, limit);
}

// Read each run once for both rankings. The API may cap a page below our
// requested limit, so finish only when we reach the first page's exact count.
async function skillRuns(db: SupabaseClient, start: string, end: string) {
  const skills = new Map<string, number>();
  const versions = new Map<string, number>();
  let total: number | undefined;
  let seen = 0;
  let sentinels = 0;
  let cursor = "";
  do {
    const query = db.from("telemetry_events")
      .select("id, skill, gstack_version", total === undefined ? { count: "exact" } : {})
      .eq("event_type", "skill_run")
      .gte("event_timestamp", start)
      .lt("event_timestamp", end)
      .or(`received_at.is.null,received_at.lt.${end}`)
      .order("id")
      .limit(1000);
    if (cursor) query.gt("id", cursor);
    const { data, count, error } = await query;
    if (error || !Array.isArray(data)) throw new Error("Missing skill runs");
    if (total === undefined) {
      if (!isCount(count)) throw new Error("Missing skill run count");
      total = count;
    }
    if ((!data.length && seen < total) || seen + data.length > total) {
      throw new Error("Inconsistent skill run count");
    }
    for (const { id, skill, gstack_version: version } of data) {
      if (typeof id !== "string" || id <= cursor || typeof version !== "string" ||
        (skill !== null && typeof skill !== "string")) {
        throw new Error("Invalid skill run");
      }
      cursor = id;
      // This legacy housekeeping event never represented an invocation.
      if (skill === "_pending_finalize") {
        sentinels++;
        continue;
      }
      // Count anonymous runs in the total without ranking their placeholders.
      if (skill && skill !== "unknown") skills.set(skill, (skills.get(skill) ?? 0) + 1);
      if (version && version !== "unknown") versions.set(version, (versions.get(version) ?? 0) + 1);
    }
    seen += data.length;
  } while (seen < total);

  return {
    weekly_skill_runs: total - sentinels,
    top_skills: top(skills, 10).map(([skill, count]) => ({ skill, count })),
    versions: top(versions, 5).map(([version, count]) => ({ version, count })),
  };
}

function validRanking(rows: unknown, key: "version" | "skill", limit: number) {
  return Array.isArray(rows) && rows.length <= limit && rows.every(row =>
    typeof row?.[key] === "string" && row[key].length > 0 && row[key].length <= 50 &&
    isCount(row.count) && Object.keys(row).length === 2
  );
}

function validCrashes(rows: unknown) {
  return Array.isArray(rows) && rows.length <= 5 && rows.every(row =>
    typeof row?.error_class === "string" && typeof row.gstack_version === "string" &&
    isCount(row.total_occurrences) && isCount(row.identified_users) && Object.keys(row).length === 4
  );
}

function change(current: number, previous: number) {
  return previous ? Math.round(((current - previous) / previous) * 100) : null;
}

export async function communityPulse(
  connect: () => SupabaseClient,
  now = Date.now(),
  log: (message: string) => void = console.error,
) {
  let stage = "connect";
  try {
    const db = connect();
    stage = "cache_read";
    const { data: cached, error } = await db.from("community_pulse_cache")
      .select("data, refreshed_at")
      .eq("id", 1)
      .maybeSingle();
    if (error) throw new Error("Cache unavailable");

    // Ignore the old, truncated format even during its normal lifetime.
    const refreshedAt = Date.parse(cached?.refreshed_at ?? "");
    const age = now - refreshedAt;
    const data = cached?.data;
    if (age >= 0 && age < CACHE_MS && Date.parse(data?.as_of) === refreshedAt &&
      isCount(data.weekly_update_checks) && data.weekly_active === data.weekly_update_checks &&
      isCount(data.previous_week_update_checks) && isCount(data.weekly_skill_runs) &&
      data.change_pct === change(data.weekly_update_checks, data.previous_week_update_checks) &&
      validRanking(data.top_skills, "skill", 10) && validRanking(data.versions, "version", 5) &&
      validCrashes(data.crashes) && Object.keys(data).length === 9) {
      const ttl = Math.floor((CACHE_MS - age) / 1000);
      return Response.json(data, { headers: { "Cache-Control": `public, max-age=${ttl}` } });
    }

    const end = new Date(now).toISOString();
    const weekAgo = new Date(now - WEEK_MS).toISOString();
    const twoWeeksAgo = new Date(now - 2 * WEEK_MS).toISOString();
    stage = "current_update_checks";
    const current = await updateChecks(db, weekAgo, end);
    stage = "previous_update_checks";
    const previous = await updateChecks(db, twoWeeksAgo, weekAgo);
    stage = "skill_runs";
    const runs = await skillRuns(db, weekAgo, end);
    stage = "crash_clusters";
    const { data: crashes, error: crashError } = await db.from("crash_clusters")
      .select("error_class, gstack_version, total_occurrences, identified_users")
      .order("total_occurrences", { ascending: false })
      .order("error_class")
      .order("gstack_version")
      .limit(5);
    if (crashError || !validCrashes(crashes)) throw new Error("Missing crash clusters");

    const result = {
      as_of: end,
      weekly_update_checks: current,
      previous_week_update_checks: previous,
      weekly_active: current, // Deprecated wire alias for older clients. Counts requests.
      change_pct: change(current, previous),
      ...runs,
      crashes,
    };
    stage = "cache_write";
    const write = await db.from("community_pulse_cache")
      .upsert({ id: 1, data: result, refreshed_at: result.as_of });
    if (write.error) throw new Error("Cache write failed");
    return Response.json(result, { headers: { "Cache-Control": "public, max-age=3600" } });
  } catch {
    // Never expose query text, caller-supplied labels, keys or raw SDK errors.
    reportSafely(log, JSON.stringify({ event: "community_pulse_unavailable", stage, status: 503 }));
    return Response.json(
      { error: "Community statistics unavailable" },
      { status: 503, headers: { "Cache-Control": "no-store" } },
    );
  }
}
