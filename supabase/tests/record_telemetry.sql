-- Run on a disposable migrated database as its owner. Nothing is committed.
BEGIN;
CREATE TEMP TABLE sample AS SELECT jsonb_build_object(
  'event_id', gen_random_uuid(), 'v', 1, 'event_type', 'skill_run',
  'ts', '2026-06-01T00:00:00Z', 'outcome', 'success',
  'gstack_version', '1.0', 'os', 'linux', 'installation_id', gen_random_uuid()
) AS event;
GRANT SELECT ON sample TO anon;
SET LOCAL ROLE anon;

DO $$
DECLARE
  item jsonb := (SELECT event FROM sample);
BEGIN
  IF public.record_telemetry(jsonb_build_array(item, item)) <> 1 OR
     public.record_telemetry(jsonb_build_array(item)) <> 0 THEN
    RAISE EXCEPTION 'expected exactly one insert across batch and retry';
  END IF;
  IF public.record_telemetry(jsonb_build_array(item || jsonb_build_object(
    'event_id', gen_random_uuid(), 'gstack_version', '2.0'
  ))) <> 1 THEN
    RAISE EXCEPTION 'expected a second event for the same installation';
  END IF;
  IF public.record_telemetry(jsonb_build_array(item - 'event_id' - 'installation_id')) <> 1 THEN
    RAISE EXCEPTION 'legacy anonymous insert failed';
  END IF;
  IF EXISTS (SELECT FROM public.installations) OR EXISTS (SELECT FROM public.telemetry_events) THEN
    RAISE EXCEPTION 'ingest must not grant read access';
  END IF;
  BEGIN
    PERFORM public.record_telemetry((SELECT jsonb_agg(item) FROM generate_series(1,101)));
    RAISE EXCEPTION 'oversize batch accepted';
  EXCEPTION WHEN invalid_parameter_value THEN NULL;
  END;
END;
$$;

RESET ROLE;
DO $$
DECLARE
  client text := (SELECT event->>'installation_id' FROM sample);
BEGIN
  IF (SELECT count(*) FROM public.telemetry_events WHERE installation_id = client) <> 2
     OR (SELECT gstack_version FROM public.installations WHERE installation_id = client) IS DISTINCT FROM '2.0' THEN
    RAISE EXCEPTION 'unexpected event count or installation metadata';
  END IF;
END;
$$;

-- Simulate an ancillary write failure and require atomic rollback.
ALTER TABLE public.installations ADD CONSTRAINT test_reject_insert CHECK (false) NOT VALID;
SET LOCAL ROLE anon;
DO $$
BEGIN
  PERFORM public.record_telemetry(jsonb_build_array(
    (SELECT event || jsonb_build_object('event_id', gen_random_uuid()) FROM sample)
  ));
  RAISE EXCEPTION 'expected installation failure';
EXCEPTION WHEN SQLSTATE 'PT503' THEN NULL;
END;
$$;
RESET ROLE;
DO $$
BEGIN
  IF (SELECT count(*) FROM public.telemetry_events
      WHERE installation_id = (SELECT event->>'installation_id' FROM sample)) <> 2 THEN
    RAISE EXCEPTION 'partial event write';
  END IF;
END;
$$;
ROLLBACK;
