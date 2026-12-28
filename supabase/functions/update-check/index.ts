import { createClient } from "@supabase/supabase-js";
import { updateCheck } from "./handler.ts";

const current = Deno.env.get("GSTACK_CURRENT_VERSION") || "1.1.3.0";

Deno.serve((request) => updateCheck(
  request,
  current,
  async (row) => {
    const db = createClient(
      Deno.env.get("SUPABASE_URL") ?? "",
      Deno.env.get("SUPABASE_ANON_KEY") ?? "",
    );
    return await db.from("update_checks").insert(row);
  },
  (signal) => {
    const log = signal.outcome === "write_failed" ? console.error
      : signal.outcome === "recorded" ? console.info : console.warn;
    log(JSON.stringify(signal));
  },
));
