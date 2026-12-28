// Shared by the local sync command and the public ingest handler. Keep this
// projection independent of both runtimes and of any database credentials.
export const MAX_BATCH_SIZE = 100;
export const MAX_PAYLOAD_BYTES = 50_000;

export interface TelemetryEvent {
  v: 1;
  ts: string;
  event_type: "skill_run" | "upgrade_prompted" | "upgrade_completed";
  gstack_version: string;
  os: string;
  outcome: "success" | "error" | "abort" | "unknown";
  event_id?: string;
  installation_id?: string;
  session_id?: string;
  skill?: string;
  arch?: string;
  duration_s?: number;
  error_class?: string;
  used_browse?: boolean;
  sessions?: number;
}

const uuidV4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const errorCategories = new Set([
  "timeout", "network", "authentication_error", "permission_denied", "rate_limit",
  "validation", "configuration", "command_failed", "crash", "unknown",
]);

function isTimestamp(ts: unknown): ts is string {
  if (typeof ts !== "string" || !/^(?!0000)\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(ts)) {
    return false;
  }
  const date = new Date(ts);
  return Number.isFinite(date.getTime()) &&
    date.toISOString() === (ts.length === 20 ? ts.slice(0, -1) + ".000Z" : ts);
}

export function sanitizeEvent(raw: unknown, allowCommunity: boolean): TelemetryEvent | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const {
    v, ts, event_type, os, gstack_version, outcome, event_id, installation_id,
    session_id, skill, arch, error_class, duration_s, sessions, used_browse,
  } = raw as Record<string, unknown>;
  // Older skill wrappers emitted a synthetic run just to flush pending files.
  if (skill === "_pending_finalize" || v !== 1 || !isTimestamp(ts) ||
      (event_type !== "skill_run" && event_type !== "upgrade_prompted" && event_type !== "upgrade_completed") ||
      (outcome !== "success" && outcome !== "error" && outcome !== "abort" && outcome !== "unknown") ||
      typeof os !== "string" || !os || typeof gstack_version !== "string" || !gstack_version) {
    return null;
  }

  // Only counts by UTC day and event type. Preserve the required v1 shape
  // for older endpoints without revealing device, result or timing details.
  const event: TelemetryEvent = {
    v, ts: ts.slice(0, 10) + "T00:00:00Z", event_type,
    os: "unknown", gstack_version: "unknown", outcome: "unknown",
  };
  if (typeof event_id === "string" && uuidV4.test(event_id)) {
    const receipt = event_id.toLowerCase().replaceAll("-", "");
    const reused = [installation_id, session_id].some((id) =>
      typeof id === "string" && id.toLowerCase().replaceAll("-", "") === receipt
    );
    if (!reused) event.event_id = event_id;
  }

  // Both the original and the current opt-in must permit community details.
  // Older loggers could use 16 random bytes encoded as hex instead of a UUID.
  if (!allowCommunity || typeof installation_id !== "string" ||
      !(uuidV4.test(installation_id) || /^[0-9a-f]{32}$/i.test(installation_id))) {
    return event;
  }
  event.installation_id = installation_id;
  event.ts = ts;
  event.outcome = outcome;
  if (gstack_version.length <= 20 && /^v?\d+(?:\.\d+){0,3}$/.test(gstack_version)) {
    event.gstack_version = gstack_version;
  }
  if (/^(linux|darwin|freebsd|openbsd|netbsd|windows_nt|win32|sunos|aix|android)$/.test(os)) event.os = os;
  if (typeof arch === "string" && /^(x86_64|x64|amd64|arm64|aarch64|armv7l|i[3-6]86|ppc64le|riscv64|s390x)$/.test(arch)) {
    event.arch = arch;
  }
  if (typeof session_id === "string" && (uuidV4.test(session_id) || /^(?:update-)?\d{1,10}-\d{10}$/.test(session_id))) {
    event.session_id = session_id;
  }
  if (typeof skill === "string" && /^[a-z][a-z0-9_-]{0,49}$/.test(skill)) event.skill = skill;
  if (typeof error_class === "string" && errorCategories.has(error_class.toLowerCase())) {
    event.error_class = error_class.toLowerCase();
  }
  if (typeof duration_s === "number" && duration_s >= 0 && duration_s <= 86400) event.duration_s = duration_s;
  if (typeof sessions === "number" && Number.isInteger(sessions) && sessions > 0 && sessions <= 2147483647) {
    event.sessions = sessions;
  }
  if (typeof used_browse === "boolean") event.used_browse = used_browse;
  return event;
}
