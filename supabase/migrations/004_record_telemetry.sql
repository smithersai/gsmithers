-- A lost acknowledgement may cause the same event to arrive twice.
-- ON CONFLICT without a target requires no SELECT policy on the event table.
-- A table-returning RPC or ON CONFLICT (id) would break the insert-only role.
CREATE FUNCTION public.record_telemetry(batch jsonb)
RETURNS integer
LANGUAGE plpgsql SECURITY INVOKER SET search_path = ''
AS $$
DECLARE
  inserted integer;
BEGIN
  IF batch IS NULL OR jsonb_typeof(batch) <> 'array'
     OR jsonb_array_length(batch) NOT BETWEEN 1 AND 100 THEN
    RAISE EXCEPTION 'invalid batch' USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.telemetry_events (
    id, schema_version, event_type, gstack_version, os, arch, event_timestamp,
    skill, session_id, duration_s, outcome, error_class, used_browse,
    concurrent_sessions, installation_id
  )
  SELECT coalesce(event_id, gen_random_uuid()), v, event_type, gstack_version,
    os, arch, ts, skill, session_id, duration_s, outcome, error_class,
    coalesce(used_browse, false), coalesce(sessions, 1), installation_id
  FROM jsonb_to_recordset(batch) AS e(
    event_id uuid, v integer, event_type text, gstack_version text, os text,
    arch text, ts timestamptz, skill text, session_id text, duration_s numeric,
    outcome text, error_class text, used_browse boolean, sessions integer,
    installation_id text
  )
  ON CONFLICT DO NOTHING;

  GET DIAGNOSTICS inserted = ROW_COUNT;
  RETURN inserted;
END;
$$;
REVOKE ALL ON FUNCTION public.record_telemetry(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.record_telemetry(jsonb) TO anon;

-- Only inserted community events advance last_seen. Anon cannot read the
-- existing row to perform a PostgREST upsert. Keep that specific operation
-- inside a trigger with a fixed search path and no callable API.
CREATE FUNCTION public.track_telemetry_installation()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
BEGIN
  INSERT INTO public.installations AS i (installation_id, last_seen, gstack_version, os)
  VALUES (NEW.installation_id, now(), left(NEW.gstack_version, 20), left(NEW.os, 20))
  ON CONFLICT (installation_id) DO UPDATE
    SET last_seen = excluded.last_seen,
        gstack_version = excluded.gstack_version,
        os = excluded.os
    WHERE i.last_seen IS NULL OR i.last_seen <= excluded.last_seen;
  RETURN NULL;
EXCEPTION WHEN OTHERS THEN
  -- Roll back the batch. Do not expose a failed row or acknowledge a partial write.
  RAISE EXCEPTION 'installation tracking failed' USING ERRCODE = 'PT503';
END;
$$;
REVOKE ALL ON FUNCTION public.track_telemetry_installation() FROM PUBLIC, anon, authenticated;
CREATE TRIGGER telemetry_installation_seen
AFTER INSERT ON public.telemetry_events
FOR EACH ROW WHEN (
  NEW.installation_id ~* '^([0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$'
)
EXECUTE FUNCTION public.track_telemetry_installation();
