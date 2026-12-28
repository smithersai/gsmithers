import { readBody, reportSafely } from "../_shared/http.ts";

type Check = { gstack_version: string; os: string };
type Outcome = "invalid" | "too_large" | "recorded" | "write_failed";
type Signal = { event: "telemetry.update_check"; outcome: Outcome; durationMs: number };

// Returning the latest version is independent of recording a community ping.
export async function updateCheck(
  request: Request,
  current: string,
  write: (row: Check) => Promise<{ error: unknown }>,
  report: (signal: Signal) => void | Promise<void>,
) {
  const start = performance.now();
  const response = new Response(current);
  if (request.method !== "POST") return response;
  function finish(outcome: Outcome) {
    reportSafely<Signal>(report, {
      event: "telemetry.update_check", outcome,
      durationMs: Math.round(performance.now() - start),
    });
    return response;
  }

  let row: Check;
  try {
    const bytes = await readBody(request, 1024);
    if (!bytes) return finish("too_large");
    const { version, os } = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    if (typeof version !== "string" || version.length > 20 || !/^v?\d+(?:\.\d+){0,3}$/.test(version) ||
      typeof os !== "string" || !/^[a-z0-9_]{1,20}$/.test(os)) return finish("invalid");
    row = { gstack_version: version, os };
  } catch {
    return finish("invalid");
  }
  try {
    const { error } = await write(row);
    return finish(error ? "write_failed" : "recorded");
  } catch {
    return finish("write_failed");
  }
}
