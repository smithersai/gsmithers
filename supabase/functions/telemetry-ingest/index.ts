import { createClient } from "@supabase/supabase-js";
import { ingest } from "./handler.ts";

Deno.serve((request) => ingest(
  request,
  async (batch) => {
    // The RPC inserts under the caller's anonymous role. No event read access.
    const db = createClient(
      Deno.env.get("SUPABASE_URL") ?? "",
      Deno.env.get("SUPABASE_ANON_KEY") ?? "",
    );
    return await db.rpc("record_telemetry", { batch });
  },
  (signal) => {
    const log = signal.status >= 500 ? console.error
      : signal.status >= 400 || signal.skipped ? console.warn : console.info;
    log(JSON.stringify(signal));
  },
));
