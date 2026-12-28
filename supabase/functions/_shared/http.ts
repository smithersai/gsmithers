// Content-Length can be absent or inaccurate. Bound the actual bytes even
// when the transport streams a body and never specifies a length.
export async function readBody(request: Request, limit: number): Promise<Uint8Array | null> {
  if (Number(request.headers.get("content-length")) > limit) return null;
  const bytes = new Uint8Array(limit);
  let length = 0;
  const reader = request.body?.getReader();
  if (!reader) return bytes.subarray(0, 0);
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return bytes.subarray(0, length);
      if (value.length > bytes.length - length) {
        void reader.cancel().catch(() => {});
        return null;
      }
      bytes.set(value, length);
      length += value.length;
    }
  } finally {
    reader.releaseLock();
  }
}

// A reporting failure must not turn committed work into a retry.
export function reportSafely<T>(report: (event: T) => void | Promise<void>, event: T) {
  try {
    void Promise.resolve(report(event)).catch(() => {});
  } catch { /* best effort */ }
}
