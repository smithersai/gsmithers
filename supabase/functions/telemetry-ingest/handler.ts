import { readBody, reportSafely } from "../_shared/http.ts";
import { MAX_BATCH_SIZE, MAX_PAYLOAD_BYTES, sanitizeEvent, type TelemetryEvent } from "./contract.ts";

type Outcome = "method" | "too_large" | "invalid" | "batch_limit" | "skipped" |
  "insert_failed" | "installation_failed" | "partial" | "ok";

export interface IngestSignal {
  event: "telemetry.ingest";
  outcome: Outcome;
  status: number;
  durationMs: number;
  received: number;
  inserted: number;
  duplicates: number;
  skipped: number;
}

type RecordEvents = (batch: TelemetryEvent[]) => Promise<{
  data: unknown;
  error: { code: string } | null;
}>;

export async function ingest(
  request: Request,
  record: RecordEvents,
  report: (signal: IngestSignal) => void | Promise<void>,
): Promise<Response> {
  const start = performance.now();
  let received = 0, inserted = 0, duplicates = 0, skipped = 0;

  function finish(status: number, outcome: Outcome) {
    const signal: IngestSignal = {
      event: "telemetry.ingest", outcome, status,
      durationMs: Math.round(performance.now() - start),
      received, inserted, duplicates, skipped,
    };
    reportSafely(report, signal);
    const headers = new Headers({ "Cache-Control": "no-store" });
    if (status === 405) headers.set("Allow", "POST");
    const body = status === 200
      ? { accepted: inserted + duplicates, inserted, duplicates, skipped }
      : { error: status >= 500 ? "unavailable" : outcome };
    return Response.json(body, { status, headers });
  }

  if (request.method !== "POST") return finish(405, "method");
  let payload: unknown;
  try {
    const bytes = await readBody(request, MAX_PAYLOAD_BYTES);
    if (!bytes) return finish(413, "too_large");
    payload = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return finish(400, "invalid");
  }
  const raw: unknown[] = Array.isArray(payload) ? payload : [payload];
  received = raw.length;
  if (received > MAX_BATCH_SIZE) return finish(400, "batch_limit");
  const events: TelemetryEvent[] = [];
  for (const item of raw) {
    const event = sanitizeEvent(item, true);
    if (event) events.push(event);
    else skipped++;
  }
  if (!events.length) return finish(200, "skipped");

  try {
    const { data, error } = await record(events);
    if (error?.code === "PT503") return finish(503, "installation_failed");
    if (error || typeof data !== "number" || !Number.isInteger(data) || data < 0 || data > events.length) {
      return finish(503, "insert_failed");
    }
    inserted = data;
    duplicates = events.length - data;
  } catch {
    return finish(503, "insert_failed");
  }
  return finish(200, skipped ? "partial" : "ok");
}
