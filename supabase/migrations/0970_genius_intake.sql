-- Genius intake (ADR-001 phase 6): webhooks and schedules enter /api/genius/turn as a SYSTEM principal acting for a named owner.
-- A source maps a secret to a workspace and an owner. Deliveries are an outbox with retry and a dead-letter state. Server-side only.

CREATE TABLE IF NOT EXISTS public.genius_intake_sources (
  id text PRIMARY KEY CHECK (id ~ '^[a-z0-9_-]{3,40}$'),
  workspace_id text NOT NULL,
  owner_user_id text NOT NULL,
  secret_hash text NOT NULL CHECK (secret_hash ~ '^[0-9a-f]{64}$'),
  label text NOT NULL DEFAULT '',
  enabled boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS public.genius_intake_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source_id text NOT NULL REFERENCES public.genius_intake_sources (id) ON DELETE CASCADE,
  delivery_id text NOT NULL CHECK (length(delivery_id) BETWEEN 1 AND 120),
  workspace_id text NOT NULL,
  payload jsonb NOT NULL CHECK (pg_column_size(payload) <= 100000),
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'processing', 'retry', 'done', 'dead')),
  attempts integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  lease_until timestamptz,
  last_error text,
  turn_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (source_id, delivery_id)
);
CREATE INDEX IF NOT EXISTS genius_intake_events_due ON public.genius_intake_events (next_attempt_at) WHERE status IN ('queued', 'retry', 'processing');
ALTER TABLE public.genius_intake_sources ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.genius_intake_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.genius_intake_sources, public.genius_intake_events FROM anon, authenticated;

CREATE OR REPLACE FUNCTION public.zedue_intake_source(p_id text) RETURNS jsonb
LANGUAGE sql SECURITY DEFINER SET search_path TO 'public', 'pg_temp'
AS $$ SELECT to_jsonb(s) FROM public.genius_intake_sources s WHERE id = p_id AND enabled $$;

-- queued=false when this delivery id was already received (a webhook retry): the existing event is returned, nothing is queued twice
CREATE OR REPLACE FUNCTION public.zedue_intake_enqueue(p_source text, p_delivery text, p_ws text, p_payload jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public', 'pg_temp'
AS $$
DECLARE r public.genius_intake_events;
BEGIN
  INSERT INTO public.genius_intake_events (source_id, delivery_id, workspace_id, payload) VALUES (p_source, p_delivery, p_ws, p_payload)
    ON CONFLICT (source_id, delivery_id) DO NOTHING RETURNING * INTO r;
  IF FOUND THEN RETURN jsonb_build_object('queued', true, 'event_id', r.id, 'status', r.status); END IF;
  SELECT * INTO r FROM public.genius_intake_events WHERE source_id = p_source AND delivery_id = p_delivery;
  RETURN jsonb_build_object('queued', false, 'event_id', r.id, 'status', r.status, 'turn_id', r.turn_id);
END $$;

-- takes one named event, or up to p_limit that are due (queued, retry, or a processing lease that expired); each is leased for 2 minutes
CREATE OR REPLACE FUNCTION public.zedue_intake_claim(p_event uuid, p_limit integer) RETURNS jsonb
LANGUAGE sql SECURITY DEFINER SET search_path TO 'public', 'pg_temp'
AS $$
  WITH taken AS (
    UPDATE public.genius_intake_events e SET status = 'processing', attempts = e.attempts + 1, lease_until = now() + interval '2 minutes', updated_at = now()
    WHERE e.id IN (
      SELECT id FROM public.genius_intake_events
      WHERE (p_event IS NULL OR id = p_event)
        AND ((status IN ('queued', 'retry') AND next_attempt_at <= now()) OR (status = 'processing' AND lease_until < now()))
      ORDER BY next_attempt_at LIMIT greatest(least(coalesce(p_limit, 1), 20), 1) FOR UPDATE SKIP LOCKED)
    RETURNING e.*)
  SELECT coalesce(jsonb_agg(to_jsonb(taken)), '[]'::jsonb) FROM taken
$$;

-- failure backs off 2^attempts minutes; the 5th failure parks the event as dead (the dead-letter state, kept for inspection)
CREATE OR REPLACE FUNCTION public.zedue_intake_finish(p_event uuid, p_ok boolean, p_error text, p_turn text) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public', 'pg_temp'
AS $$
DECLARE e public.genius_intake_events; st text;
BEGIN
  SELECT * INTO e FROM public.genius_intake_events WHERE id = p_event FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF p_ok THEN st := 'done';
  ELSIF e.attempts >= 5 THEN st := 'dead';
  ELSE st := 'retry'; END IF;
  UPDATE public.genius_intake_events SET status = st, lease_until = NULL, last_error = left(p_error, 500), turn_id = coalesce(p_turn, turn_id), updated_at = now(),
    next_attempt_at = CASE WHEN st = 'retry' THEN now() + make_interval(mins => power(2, e.attempts)::int) ELSE next_attempt_at END
  WHERE id = p_event;
  RETURN st;
END $$;

REVOKE ALL ON FUNCTION public.zedue_intake_source(text), public.zedue_intake_enqueue(text, text, text, jsonb), public.zedue_intake_claim(uuid, integer), public.zedue_intake_finish(uuid, boolean, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.zedue_intake_source(text), public.zedue_intake_enqueue(text, text, text, jsonb), public.zedue_intake_claim(uuid, integer), public.zedue_intake_finish(uuid, boolean, text, text) TO service_role;
