import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { communityPulse } from "../supabase/functions/community-pulse/pulse.ts";

const asOf = "2026-09-15T12:00:00.000Z";
const now = Date.parse(asOf);
const legacy = { weekly_active: 0, change_pct: 0, top_skills: [], versions: [], crashes: [] };
const empty = {
  ...legacy, as_of: asOf, weekly_update_checks: 0, previous_week_update_checks: 0,
  change_pct: null, weekly_skill_runs: 0,
};
type Reply = { data?: unknown; count?: number | null; error?: unknown } | Error;

// Record the actual Supabase query chains. Neither the Deno entry point nor
// the remote SDK is loaded by these tests.
async function request(...replies: Reply[]) {
  const calls: { table: string; ops: unknown[][] }[] = [];
  const db = {
    from(table: string) {
      const ops: unknown[][] = [];
      calls.push({ table, ops });
      const result = replies.shift();
      if (!result || result instanceof Error) throw result ?? new Error("Unexpected query");
      const query = Promise.resolve(result);
      for (const op of ["select", "eq", "maybeSingle", "gte", "lt", "gt", "or", "order", "limit", "upsert"]) {
        Object.assign(query, { [op](...args: unknown[]) { ops.push([op, ...args]); return query; } });
      }
      return query;
    },
  };
  const logs: string[] = [];
  const connect = () => db as unknown as ReturnType<Parameters<typeof communityPulse>[0]>;
  const response = await communityPulse(connect, now, message => logs.push(message));
  return { response, body: await response.json(), calls, logs };
}

describe("community pulse", () => {
  test("counts all runs and ranks both dimensions after the last page", async () => {
    // A server with a lower page limit returns short pages before the end.
    const rows = Array.from({ length: 2002 }, (_, i) => ({
      id: String(i).padStart(4, "0"),
      skill: i < 1000 ? "a" : i === 1000 ? null : "__proto__",
      gstack_version: i < 1000 ? "a" : "b",
    }));
    const { response, body, calls } = await request(
      { data: { data: legacy, refreshed_at: asOf } },
      { count: 7 }, { count: 4 },
      { count: rows.length, data: rows.slice(0, 800) },
      { data: rows.slice(800, 1600) }, { data: rows.slice(1600) },
      { data: [] }, {},
    );
    expect(response.status).toBe(200);
    expect(body).toEqual({
      as_of: asOf, weekly_update_checks: 7, previous_week_update_checks: 4,
      weekly_active: 7, change_pct: 75, weekly_skill_runs: 2002, crashes: [],
      top_skills: [{ skill: "__proto__", count: 1001 }, { skill: "a", count: 1000 }],
      versions: [{ version: "b", count: 1002 }, { version: "a", count: 1000 }],
    });
    expect(calls[1].ops).toEqual([
      ["select", "*", { count: "exact", head: true }],
      ["gte", "checked_at", "2026-09-08T12:00:00.000Z"], ["lt", "checked_at", asOf],
    ]);
    expect(calls[2].ops.slice(1)).toEqual([
      ["gte", "checked_at", "2026-09-01T12:00:00.000Z"],
      ["lt", "checked_at", "2026-09-08T12:00:00.000Z"],
    ]);
    for (const query of calls.slice(3, 6)) {
      expect(query.table).toBe("telemetry_events");
      expect(query.ops).toContainEqual(["eq", "event_type", "skill_run"]);
      expect(query.ops).toContainEqual(["order", "id"]);
      expect(query.ops).toContainEqual(["gte", "event_timestamp", "2026-09-08T12:00:00.000Z"]);
      expect(query.ops).toContainEqual(["lt", "event_timestamp", asOf]);
      expect(query.ops).toContainEqual(["or", `received_at.is.null,received_at.lt.${asOf}`]);
    }
    expect(calls[3].ops[0]).toEqual(["select", "id, skill, gstack_version", { count: "exact" }]);
    expect(calls[4].ops).toContainEqual(["gt", "id", "0799"]);
    expect(calls[5].ops).toContainEqual(["gt", "id", "1599"]);
    expect(calls[6].ops.slice(1)).toEqual([
      ["order", "total_occurrences", { ascending: false }], ["order", "error_class"],
      ["order", "gstack_version"], ["limit", 5],
    ]);
    expect(calls[7]).toEqual({
      table: "community_pulse_cache", ops: [["upsert", { id: 1, data: body, refreshed_at: asOf }]],
    });
  });

  test("anonymous runs count toward volume only and ties use label order", async () => {
    const rows = [
      { id: "a", skill: "ship", gstack_version: "2" },
      { id: "b", skill: "unknown", gstack_version: "unknown" },
      { id: "c", skill: "review", gstack_version: "1" },
      { id: "d", skill: null, gstack_version: "unknown" },
      { id: "e", skill: "_pending_finalize", gstack_version: "3" },
    ];
    const { body, logs } = await request(
      { data: null }, { count: 2 }, { count: 4 }, { count: rows.length, data: rows }, { data: [] }, {},
    );
    expect(body.weekly_skill_runs).toBe(4);
    expect(body.change_pct).toBe(-50);
    expect(body.top_skills).toEqual([{ skill: "review", count: 1 }, { skill: "ship", count: 1 }]);
    expect(body.versions).toEqual([{ version: "1", count: 1 }, { version: "2", count: 1 }]);
    expect(logs).toEqual([]);
  });

  test("a measured zero is a cacheable result with no change baseline", async () => {
    const { response, body } = await request(
      { data: null }, { count: 0 }, { count: 0 }, { count: 0, data: [] }, { data: [] }, {},
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("public, max-age=3600");
    expect(body).toEqual(empty);
  });

  test("a fresh complete snapshot only receives its remaining cache lifetime", async () => {
    const refreshed_at = new Date(now - 3500_000).toISOString();
    const data = { ...empty, as_of: refreshed_at };
    const { response, body, calls } = await request({ data: { refreshed_at, data } });
    expect(response.headers.get("cache-control")).toBe("public, max-age=100");
    expect(body).toEqual(data);
    expect(calls.length).toBe(1);
  });

  test("only complete, bounded snapshots can be served from cache", async () => {
    const crashes = [{ error_class: "timeout", gstack_version: "1", total_occurrences: 1, identified_users: 1 }];
    const good = { ...empty, weekly_skill_runs: 1, top_skills: [{ skill: "qa", count: 1 }], crashes };
    const cached = (data: unknown) => ({ data: { refreshed_at: asOf, data } });
    expect((await request(cached(good))).body).toEqual(good);
    for (const stale of [
      { ...good, top_skills: [{ skill: "qa", count: -1 }] },
      { ...good, versions: [{ version: "1", count: 1, debug: "private" }] },
      { ...good, crashes: [{ ...crashes[0], debug: "private" }] },
      { ...good, debug: "private" },
    ]) {
      const result = await request(cached(stale), { count: 0 }, { count: 0 }, { count: 0, data: [] }, { data: [] }, {});
      expect(result.body).toEqual(empty);
      expect(result.calls.length).toBe(6);
    }
  });

  const run = { id: "a", skill: "ship", gstack_version: "1" };
  const success = [
    { data: null }, { count: 3 }, { count: 2 }, { count: 2, data: [run] },
    { data: [{ ...run, id: "b" }] }, { data: [] }, {},
  ];
  const stages = ["cache_read", "current_update_checks", "previous_update_checks",
    "skill_runs", "skill_runs", "crash_clusters", "cache_write"];
  for (const [i, name] of ["cache read", "current", "previous", "runs", "next page", "crashes", "cache write"].entries()) {
    test(`${name} errors and exceptions stop the request without a cacheable success`, async () => {
      for (const fault of [{ ...success[i], error: "private" }, new Error("private")]) {
        const { response, body, calls, logs } = await request(...success.slice(0, i), fault, ...success.slice(i + 1));
        expect(response.status).toBe(503);
        expect(response.headers.get("cache-control")).toBe("no-store");
        expect(body).toEqual({ error: "Community statistics unavailable" });
        expect(logs.map(m => JSON.parse(m))).toEqual([
          { event: "community_pulse_unavailable", stage: stages[i], status: 503 },
        ]);
        expect(calls).toHaveLength(i + 1);
        if (i < 6) expect(calls.flatMap(c => c.ops).some(op => op[0] === "upsert")).toBe(false);
      }
    });
  }

  test("missing counts, short reads, repeated pages and malformed results fail closed", async () => {
    const invalid: [number, Reply][] = [
      [1, { count: null }], [3, { data: [] }], [3, { data: null, count: 0 }],
      [4, { data: [] }], [4, { data: [run] }], [5, { data: null }], [5, { data: [{}] }],
    ];
    for (const [i, reply] of invalid) {
      const { response, calls } = await request(...success.slice(0, i), reply, ...success.slice(i + 1));
      expect(response.status).toBe(503);
      expect(calls).toHaveLength(i + 1);
    }
  });
});

function dashboard(body: unknown, curlStatus = 0) {
  const home = mkdtempSync(join(tmpdir(), "gstack-pulse-"));
  try {
    mkdirSync(join(home, "supabase"));
    writeFileSync(join(home, "supabase/config.sh"), [
      "GSTACK_SUPABASE_URL=https://test.invalid",
      "GSTACK_SUPABASE_ANON_KEY=fixture",
    ].join("\n"));
    writeFileSync(join(home, "curl"), `#!/bin/sh
case "$*" in
  *"https://test.invalid/functions/v1/community-pulse"*'apikey: fixture'*) ;;
  *) exit 2 ;;
esac
printf '%s' "$MOCK_PULSE"
exit "$MOCK_STATUS"
`, { mode: 0o755 });
    return spawnSync(join(import.meta.dir, "../bin/gstack-community-dashboard"), [], {
      cwd: home, encoding: "utf8", timeout: 5_000,
      env: {
        HOME: home, GSTACK_DIR: home, PATH: `${home}:${dirname(process.execPath)}:/usr/bin:/bin`,
        MOCK_PULSE: typeof body === "string" ? body : JSON.stringify(body, null, 2),
        MOCK_STATUS: String(curlStatus),
      },
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

describe("community dashboard", () => {
  test("reads a configured endpoint and displays measured zeros", () => {
    const { status, stdout } = dashboard(empty);
    expect(status).toBe(0);
    expect(stdout).toContain("Weekly update checks: 0");
    expect(stdout).toContain("Weekly skill runs: 0");
    expect(stdout).toContain("Change unavailable");
    expect(stdout).toContain("No crashes reported");
    expect(stdout).not.toContain("active installs");
  });

  test("renders rankings and strips terminal controls from labels", () => {
    const { status, stdout } = dashboard({
      ...empty, weekly_update_checks: 6, weekly_active: 6, previous_week_update_checks: 4,
      change_pct: 50, weekly_skill_runs: 3,
      top_skills: [{ count: 3, skill: "ship\u001b[2J" }],
      versions: [{ version: "1.5", count: 3 }],
      crashes: [{ error_class: "Timeout", gstack_version: "1.5", total_occurrences: 7 }],
    });
    expect(status).toBe(0);
    expect(stdout).toContain("Weekly update checks: 6");
    expect(stdout).toContain("Change: +50%");
    expect(stdout).toContain("/ship");
    expect(stdout).toContain("Timeout (v1.5)");
    expect(stdout).toContain("3 runs");
    expect(stdout).not.toContain("\u001b");
  });

  test("labels a legacy count as checks and warns about incomplete rankings", () => {
    const { status, stdout } = dashboard({ ...legacy, weekly_active: 18 });
    expect(status).toBe(0);
    expect(stdout).toContain("Weekly update checks: 18");
    expect(stdout).toContain("may be incomplete");
    expect(stdout).not.toContain("active installs");
  });

  test("transfer errors, unverified legacy zeros and invalid JSON never print statistics", () => {
    for (const result of [
      dashboard(empty, 28), dashboard(legacy), dashboard("broken"), dashboard({ error: "private" }),
      dashboard({ ...empty, versions: null }), dashboard({ ...empty, weekly_update_checks: null }),
    ]) {
      expect(result.status).toBe(1);
      expect(result.stdout).toContain("Community statistics unavailable");
      expect(result.stdout).not.toContain("Weekly");
      expect(result.stdout).not.toContain("No crashes reported");
      expect(result.stdout).not.toContain("private");
    }
  });
});
