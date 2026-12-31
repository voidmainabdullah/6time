-- Unified durable execution (ADR-001): ONE lifecycle, ONE journal and ONE recovery sweep for every runtime (turns, intake deliveries,
-- agent runs, graph runs, schedules). The journal is append-only, so any execution can be replayed and its state re-derived.
-- Server-side only (service_role).

CREATE TABLE IF NOT EXISTS public.genius_executions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('turn', 'intake', 'agent', 'graph', 'schedule', 'saga')),
  ref_id text NOT NULL CHECK (length(ref_id) BETWEEN 1 AND 160),
  parent_id uuid REFERENCES public.genius_executions (id) ON DELETE SET NULL,
  state text NOT NULL DEFAULT 'queued' CHECK (state IN ('queued', 'running', 'paused', 'succeeded', 'failed', 'cancelled', 'timed_out')),
  requested text NOT NULL DEFAULT 'none' CHECK (requested IN ('none', 'pause', 'cancel')),
  attempts integer NOT NULL DEFAULT 0,
  max_attempts integer NOT NULL DEFAULT 3 CHECK (max_attempts BETWEEN 1 AND 10),
  deadline_at timestamptz,
  lease_until timestamptz,
  checkpoint jsonb,
  error text,
  seq integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  UNIQUE (kind, ref_id)
);
CREATE INDEX IF NOT EXISTS genius_executions_active ON public.genius_executions (state, lease_until) WHERE state IN ('queued', 'running');
CREATE TABLE IF NOT EXISTS public.genius_execution_events (
  execution_id uuid NOT NULL REFERENCES public.genius_executions (id) ON DELETE CASCADE,
  seq integer NOT NULL,
  type text NOT NULL CHECK (length(type) BETWEEN 1 AND 60),
  detail jsonb,
  at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (execution_id, seq)
);
CREATE TABLE IF NOT EXISTS public.genius_schedules (
  id text PRIMARY KEY CHECK (id ~ '^[a-z0-9_-]{3,40}$'),
  workspace_id text NOT NULL,
  source_id text NOT NULL REFERENCES public.genius_intake_sources (id) ON DELETE CASCADE,
  interval_seconds integer NOT NULL CHECK (interval_seconds BETWEEN 60 AND 2678400),
  payload jsonb NOT NULL CHECK (pg_column_size(payload) <= 100000),
  next_run_at timestamptz NOT NULL,
  enabled boolean NOT NULL DEFAULT true,
  last_slot bigint,
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.genius_executions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.genius_execution_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.genius_schedules ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.genius_executions, public.genius_execution_events, public.genius_schedules FROM anon, authenticated;

-- begin or resume: the same (kind, ref) is the same execution, so a retried caller continues it instead of starting a second one
CREATE OR REPLACE FUNCTION public.zedue_exec_begin(p_ws text, p_kind text, p_ref text, p_parent uuid, p_deadline_s integer, p_max_attempts integer) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public', 'pg_temp'
AS $$
DECLARE e public.genius_executions; made boolean := false;
BEGIN
  INSERT INTO public.genius_executions (workspace_id, kind, ref_id, parent_id, deadline_at, max_attempts)
    VALUES (p_ws, p_kind, p_ref, p_parent, CASE WHEN p_deadline_s IS NULL THEN NULL ELSE now() + make_interval(secs => p_deadline_s) END, coalesce(p_max_attempts, 3))
    ON CONFLICT (kind, ref_id) DO NOTHING RETURNING * INTO e;
  IF FOUND THEN
    made := true;
    UPDATE public.genius_executions SET seq = 1 WHERE id = e.id RETURNING * INTO e;
    INSERT INTO public.genius_execution_events (execution_id, seq, type, detail) VALUES (e.id, 1, 'begin', jsonb_build_object('kind', p_kind, 'ref', p_ref));
  ELSE SELECT * INTO e FROM public.genius_executions WHERE kind = p_kind AND ref_id = p_ref; END IF;
  RETURN jsonb_build_object('created', made, 'execution', to_jsonb(e));
END $$;

CREATE OR REPLACE FUNCTION public.zedue_exec_get(p_id uuid) RETURNS jsonb
LANGUAGE sql SECURITY DEFINER SET search_path TO 'public', 'pg_temp'
AS $$ SELECT to_jsonb(e) FROM public.genius_executions e WHERE id = p_id $$;

-- appends one journal entry and extends the lease (an event is also a heartbeat)
CREATE OR REPLACE FUNCTION public.zedue_exec_event(p_id uuid, p_type text, p_detail jsonb, p_lease_s integer) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public', 'pg_temp'
AS $$
DECLARE n integer;
BEGIN
  UPDATE public.genius_executions SET seq = seq + 1, updated_at = now(), lease_until = CASE WHEN state = 'running' THEN now() + make_interval(secs => coalesce(p_lease_s, 120)) ELSE lease_until END
    WHERE id = p_id RETURNING seq INTO n;
  IF n IS NULL THEN RETURN NULL; END IF;
  INSERT INTO public.genius_execution_events (execution_id, seq, type, detail) VALUES (p_id, n, left(p_type, 60), p_detail);
  RETURN n;
END $$;

-- compare-and-set between states; the running lease is set on entry, and a terminal state stamps finish time
CREATE OR REPLACE FUNCTION public.zedue_exec_set(p_id uuid, p_from jsonb, p_to text, p_error text, p_lease_s integer) RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path TO 'public', 'pg_temp'
AS $$ UPDATE public.genius_executions SET state = p_to, updated_at = now(), error = coalesce(left(p_error, 500), error),
        attempts = CASE WHEN p_to = 'running' THEN attempts + 1 ELSE attempts END,
        lease_until = CASE WHEN p_to = 'running' THEN now() + make_interval(secs => coalesce(p_lease_s, 120)) ELSE NULL END,
        requested = CASE WHEN p_to IN ('queued', 'running') THEN requested ELSE 'none' END,
        finished_at = CASE WHEN p_to IN ('succeeded', 'failed', 'cancelled', 'timed_out') THEN now() ELSE NULL END
      WHERE id = p_id AND state = ANY (ARRAY(SELECT jsonb_array_elements_text(p_from))) RETURNING true $$;

CREATE OR REPLACE FUNCTION public.zedue_exec_checkpoint(p_id uuid, p_checkpoint jsonb) RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path TO 'public', 'pg_temp'
AS $$ UPDATE public.genius_executions SET checkpoint = p_checkpoint, updated_at = now() WHERE id = p_id AND state IN ('running', 'paused') RETURNING true $$;

CREATE OR REPLACE FUNCTION public.zedue_exec_request(p_id uuid, p_what text) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public', 'pg_temp'
AS $$
DECLARE e public.genius_executions;
BEGIN
  IF p_what NOT IN ('pause', 'cancel') THEN RAISE EXCEPTION 'pause or cancel'; END IF;
  SELECT * INTO e FROM public.genius_executions WHERE id = p_id FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  -- not running: it can be stopped right now; running: the runner sees the request at its next checkpoint
  IF e.state IN ('queued', 'paused') THEN
    UPDATE public.genius_executions SET state = CASE WHEN p_what = 'cancel' THEN 'cancelled' ELSE 'paused' END, requested = 'none', lease_until = NULL, updated_at = now(),
      finished_at = CASE WHEN p_what = 'cancel' THEN now() ELSE NULL END WHERE id = p_id;
    RETURN CASE WHEN p_what = 'cancel' THEN 'cancelled' ELSE 'paused' END;
  END IF;
  IF e.state = 'running' THEN UPDATE public.genius_executions SET requested = p_what, updated_at = now() WHERE id = p_id; RETURN 'requested'; END IF;
  RETURN e.state;
END $$;

CREATE OR REPLACE FUNCTION public.zedue_exec_events(p_id uuid, p_after integer, p_limit integer) RETURNS jsonb
LANGUAGE sql SECURITY DEFINER SET search_path TO 'public', 'pg_temp'
AS $$ SELECT coalesce(jsonb_agg(to_jsonb(x) ORDER BY x.seq), '[]'::jsonb) FROM (SELECT * FROM public.genius_execution_events WHERE execution_id = p_id AND seq > coalesce(p_after, 0) ORDER BY seq LIMIT greatest(least(coalesce(p_limit, 200), 1000), 1)) x $$;

-- the one recovery sweep: past its deadline -> timed_out; a running execution whose lease lapsed (worker died) -> queued for another
-- attempt, or failed when attempts are spent. Returns what it did, so a caller can resume the recovered ones.
CREATE OR REPLACE FUNCTION public.zedue_exec_sweep() RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public', 'pg_temp'
AS $$
DECLARE t uuid[]; r uuid[]; f uuid[];
BEGIN
  WITH x AS (UPDATE public.genius_executions SET state = 'timed_out', error = 'deadline exceeded', lease_until = NULL, finished_at = now(), updated_at = now()
             WHERE state IN ('queued', 'running') AND deadline_at IS NOT NULL AND deadline_at < now() RETURNING id) SELECT coalesce(array_agg(id), '{}') INTO t FROM x;
  WITH x AS (UPDATE public.genius_executions SET state = 'failed', error = 'worker lost and attempts spent', lease_until = NULL, finished_at = now(), updated_at = now()
             WHERE state = 'running' AND lease_until < now() AND attempts >= max_attempts RETURNING id) SELECT coalesce(array_agg(id), '{}') INTO f FROM x;
  WITH x AS (UPDATE public.genius_executions SET state = 'queued', lease_until = NULL, updated_at = now(), error = 'worker lost; recovered'
             WHERE state = 'running' AND lease_until < now() AND attempts < max_attempts RETURNING id) SELECT coalesce(array_agg(id), '{}') INTO r FROM x;
  RETURN jsonb_build_object('timed_out', to_jsonb(t), 'recovered', to_jsonb(r), 'failed', to_jsonb(f));
END $$;

-- queued AND already started (it has journal entries beyond `begin`): a recovered worker, a retry, or a time slice that yielded
CREATE OR REPLACE FUNCTION public.zedue_exec_resumable(p_kind text, p_limit integer) RETURNS jsonb
LANGUAGE sql SECURITY DEFINER SET search_path TO 'public', 'pg_temp'
AS $$ SELECT coalesce(jsonb_agg(to_jsonb(x)), '[]'::jsonb) FROM (SELECT * FROM public.genius_executions WHERE state = 'queued' AND seq > 1 AND (p_kind IS NULL OR kind = p_kind) ORDER BY updated_at LIMIT greatest(least(coalesce(p_limit, 20), 100), 1)) x $$;

-- extend the lease without writing a journal entry (a long step heartbeats this way)
CREATE OR REPLACE FUNCTION public.zedue_exec_touch(p_id uuid, p_lease_s integer) RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path TO 'public', 'pg_temp'
AS $$ UPDATE public.genius_executions SET lease_until = now() + make_interval(secs => coalesce(p_lease_s, 120)), updated_at = now() WHERE id = p_id AND state = 'running' RETURNING true $$;

-- a time slice ended: back to queued WITHOUT spending an attempt (multi-hour work advances a slice per scheduler tick)
CREATE OR REPLACE FUNCTION public.zedue_exec_yield(p_id uuid) RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path TO 'public', 'pg_temp'
AS $$ UPDATE public.genius_executions SET state = 'queued', attempts = greatest(attempts - 1, 0), lease_until = NULL, updated_at = now() WHERE id = p_id AND state = 'running' RETURNING true $$;

CREATE OR REPLACE FUNCTION public.zedue_exec_list(p_ws text, p_limit integer) RETURNS jsonb
LANGUAGE sql SECURITY DEFINER SET search_path TO 'public', 'pg_temp'
AS $$ SELECT coalesce(jsonb_agg(to_jsonb(x) - 'checkpoint'), '[]'::jsonb) FROM (SELECT * FROM public.genius_executions WHERE workspace_id = p_ws ORDER BY created_at DESC LIMIT greatest(least(coalesce(p_limit, 50), 200), 1)) x $$;

-- schedules: due ones are claimed by moving next_run_at forward in the same statement (a missed period runs ONCE, never as a stampede)
CREATE OR REPLACE FUNCTION public.zedue_schedule_create(p_id text, p_ws text, p_source text, p_interval integer, p_payload jsonb, p_first_in_s integer) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public', 'pg_temp'
AS $$
DECLARE s public.genius_schedules;
BEGIN
  INSERT INTO public.genius_schedules (id, workspace_id, source_id, interval_seconds, payload, next_run_at) VALUES (p_id, p_ws, p_source, p_interval, p_payload, now() + make_interval(secs => coalesce(p_first_in_s, p_interval)))
    ON CONFLICT (id) DO NOTHING RETURNING * INTO s;
  IF NOT FOUND THEN RETURN jsonb_build_object('created', false); END IF;
  RETURN jsonb_build_object('created', true, 'schedule', to_jsonb(s));
END $$;

CREATE OR REPLACE FUNCTION public.zedue_schedule_claim(p_limit integer) RETURNS jsonb
LANGUAGE sql SECURITY DEFINER SET search_path TO 'public', 'pg_temp'
AS $$
  WITH due AS (SELECT id, next_run_at FROM public.genius_schedules WHERE enabled AND next_run_at <= now() ORDER BY next_run_at LIMIT greatest(least(coalesce(p_limit, 10), 50), 1) FOR UPDATE SKIP LOCKED),
  moved AS (UPDATE public.genius_schedules s SET last_slot = floor(extract(epoch FROM due.next_run_at))::bigint,
              next_run_at = now() + make_interval(secs => s.interval_seconds) FROM due WHERE s.id = due.id RETURNING s.*)
  SELECT coalesce(jsonb_agg(to_jsonb(moved)), '[]'::jsonb) FROM moved
$$;

CREATE OR REPLACE FUNCTION public.zedue_schedule_list(p_ws text) RETURNS jsonb
LANGUAGE sql SECURITY DEFINER SET search_path TO 'public', 'pg_temp'
AS $$ SELECT coalesce(jsonb_agg(to_jsonb(s) ORDER BY s.created_at), '[]'::jsonb) FROM public.genius_schedules s WHERE workspace_id = p_ws $$;

CREATE OR REPLACE FUNCTION public.zedue_schedule_enable(p_id text, p_enabled boolean) RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path TO 'public', 'pg_temp'
AS $$ UPDATE public.genius_schedules SET enabled = p_enabled WHERE id = p_id RETURNING true $$;

REVOKE ALL ON FUNCTION public.zedue_exec_begin(text, text, text, uuid, integer, integer), public.zedue_exec_get(uuid), public.zedue_exec_event(uuid, text, jsonb, integer), public.zedue_exec_set(uuid, jsonb, text, text, integer), public.zedue_exec_checkpoint(uuid, jsonb), public.zedue_exec_request(uuid, text), public.zedue_exec_events(uuid, integer, integer), public.zedue_exec_sweep(), public.zedue_exec_resumable(text, integer), public.zedue_exec_touch(uuid, integer), public.zedue_exec_yield(uuid), public.zedue_exec_list(text, integer), public.zedue_schedule_create(text, text, text, integer, jsonb, integer), public.zedue_schedule_claim(integer), public.zedue_schedule_list(text), public.zedue_schedule_enable(text, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.zedue_exec_begin(text, text, text, uuid, integer, integer), public.zedue_exec_get(uuid), public.zedue_exec_event(uuid, text, jsonb, integer), public.zedue_exec_set(uuid, jsonb, text, text, integer), public.zedue_exec_checkpoint(uuid, jsonb), public.zedue_exec_request(uuid, text), public.zedue_exec_events(uuid, integer, integer), public.zedue_exec_sweep(), public.zedue_exec_resumable(text, integer), public.zedue_exec_touch(uuid, integer), public.zedue_exec_yield(uuid), public.zedue_exec_list(text, integer), public.zedue_schedule_create(text, text, text, integer, jsonb, integer), public.zedue_schedule_claim(integer), public.zedue_schedule_list(text), public.zedue_schedule_enable(text, boolean) TO service_role;
