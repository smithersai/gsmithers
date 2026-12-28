# Usage counts and delivery health

Usage reporting starts off. Read or change the setting from the installation root.

```sh
bin/gstack-config get telemetry
bin/gstack-config set telemetry off
```

Only `anonymous` and `community` enable usage collection. A missing value, a failed configuration read or an unrecognized value disables it. The separate project timeline and version lookup have their own settings.

| Setting | Data sent by the usage client |
| --- | --- |
| `off` | No usage uploads or update pings |
| `anonymous` | Event type, UTC day and a random receipt per event. Required version, OS and outcome fields contain the literal `unknown`. |
| `community` | Also the event time, skill, version, OS, architecture, result, error category, duration, browser use, session count, session ID and a stable random installation ID when available. An update ping includes version and OS. |

The receipt identifies one event across retries. It changes on every new invocation. Community fields require an installation ID from the original record and community consent at delivery. If consent changes during a queue scan, the sender leaves the batch pending. A request already in flight can still finish. Network services can observe the connection address and receipt time under either sharing option.

## Read the numbers

```sh
bin/gstack-analytics 7d
bin/gstack-analytics 30d --summary
bin/gstack-community-dashboard
```

- A regular skill writes once at completion. Guard activations have an unknown outcome. The personal dashboard computes success over successes, errors and aborts. Missing outcomes and durations stay unknown. Hook activity is separate. Historical start and finish records are paired by session or estimated start time where possible. Unmatched starts count as usage. Raw history is preserved.
- Weekly update checks count requests. A single installation can check many times. Change is unavailable when the previous seven days had zero checks. The legacy `weekly_active` field is a request-count alias.
- Skill runs use a seven-day window ending at `as_of`, excluding that instant. Anonymous events are rounded to midnight UTC, so the first and last days are approximate. They contribute volume without adding placeholder labels to rankings. Crash clusters cover all time. A complete snapshot can be cached for up to an hour.
- Missing measurements produce an unavailable message and an unsuccessful dashboard exit. A successful measurement of zero is displayed as zero. With no service configured, use the local dashboard.

## Diagnose delivery without sharing the log

The local directory is `$GSTACK_STATE_DIR/analytics`, defaulting to `~/.gstack/analytics`. Treat `skill-usage.jsonl` as private. It can contain branch names, repository names and diagnostic text. These fields stay local. Disabling reporting retains history and queued records. Re-enabling can resume delivery.

Inspect `.last-sync-status.json` for the last attempt. It records a timestamp, a fixed reason and counts, never the payload or server response. The sender processes up to 100 events and 50,000 encoded bytes per attempt. Attempts are spaced at least five minutes apart. Another invocation starts the next attempt.

| Signal | Interpretation and action |
| --- | --- |
| `sent` | The server acknowledged the batch. Compare `inserted` with `duplicates` to separate fresh inserts from retries. |
| `skipped` | Complete lines contained local-only or malformed records. A partial final line waits for its newline. |
| `warning` | A legacy endpoint acknowledged events but reported installation errors. Check the database migration level. |
| `failed` | Inspect `reason` and the optional HTTP status. Check connectivity for `transport`, the gateway for 401 or 403, database availability for 503, and response compatibility for `ack`. For `local`, check disk space and ownership. |

Avoid resetting the cursor after a failed request. The next attempt reuses the stored receipt. Legacy events lacking a receipt, and servers predating migration 004, cannot deduplicate retries reliably.

## Service operations

Apply migrations in order in an isolated environment before deploying functions. Migration 004 makes event insertion and installation tracking atomic. Its insert function runs as the caller. Only the installation trigger performs the narrow privileged write. The event and update handlers use the anonymous database key. Community aggregation uses the server-side service role. Clients send the public API key in `apikey`. Verify gateway compatibility with this header before rollout. Set `GSTACK_CURRENT_VERSION` in the update service for each release.

Deploy the functions before upgrading clients. During rollback, restore the previous functions before removing their database dependencies. Leave event data and receipts intact.

| Structured event | What to watch |
| --- | --- |
| `telemetry.ingest` | Count by status and outcome. Investigate repeated `installation_failed` or `insert_failed` before retrying. Compare received, skipped, inserted and duplicate counts. Chart the distribution of `durationMs`. |
| `telemetry.update_check` | Watch `write_failed` even when version reads succeed. A version response alone says nothing about ping persistence. |
| `community_pulse_unavailable` | Group by stage to distinguish cache, update history, skill scan and crash queries. Failures return 503 with caching disabled. |

Use fixed outcomes and stages as metric labels. Keep identifiers, timestamps, versions, payloads and raw errors out of labels.

## Reproduce offline

Run these from the repository root with dependencies available. Tests use temporary homes, a substitute transport and injected database operations. The SQL test requires a disposable database with all four migrations and the Supabase roles. It creates a temporary constraint inside a transaction and rolls back.

```sh
bun test test/telemetry*.test.ts test/community-pulse.test.ts test/analytics.test.ts test/gen-skill-docs.test.ts test/audit-compliance.test.ts
for dir in supabase/functions/*/deno.json; do (cd "$(dirname "$dir")" && deno check --no-lock --cached-only index.ts); done
deno lint supabase/functions
psql "$DISPOSABLE_DATABASE_URL" -v ON_ERROR_STOP=1 -f supabase/tests/record_telemetry.sql
```
