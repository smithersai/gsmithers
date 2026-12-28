// gstack community-pulse edge function. Only aggregated data leaves the service.
import { createClient } from "@supabase/supabase-js";
import { communityPulse } from "./pulse.ts";

Deno.serve(() =>
  communityPulse(() => createClient(
    Deno.env.get("SUPABASE_URL") ?? "",
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "",
  ))
);
