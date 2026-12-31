-- Genius agent runtime (ADR-001): independent agent identities, an inbox with leases and dead-lettering, heartbeats, a lifecycle
-- state machine, persistent per-agent run history, and the counters a supervisor needs. Server-side only (service_role).
-- An agent acts as a SYSTEM principal for its owner: it can read and propose, never write; a person still approves.

CREATE TABLE IF NOT EXISTS public.genius_agents (
  id text PRIMARY KEY CHECK (id ~ '^[a-z0-9_-]{3,40}$'),
  workspace_id text NOT NULL,
  owner_user_id text NOT NULL,
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  role text NOT NULL DEFAULT '' CHECK (length(role) <= 400),
  allow text[] NOT NULL DEFAULT '{}' CHECK (cardinality(allow) <= 20),
  state text NOT NULL DEFAULT 'created' CHECK (state IN ('created', 'idle', 'waking', 'running', 'sleeping', 'stopped', 'failed', 'quarantined')),
  max_concurrent integer NOT NULL DEFAULT 1 CHECK (max_concurrent BETWEEN 1 AND 5),
  max_turns_per_hour integer NOT NULL DEFAULT 60 CHECK (max_turns_per_hour BETWEEN 1 AND 1000),
  max_restarts integer NOT NULL DEFAULT 3 CHECK (max_restarts BETWEEN 0 AND 10),
  restarts integer NOT NULL DEFAULT 0,
  idle_sleep_seconds integer NOT NULL DEFAULT 300 CHECK (idle_sleep_seconds BETWEEN 30 AND 86400),
  last_heartbeat_at timestamptz,
  last_state_at timestamptz NOT NULL DEFAULT now(),
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS public.genius_agent_messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  agent_id text NOT NULL REFERENCES public.genius_agents (id) ON DELETE CASCADE,
  workspace_id text NOT NULL,
  sender text NOT NULL CHECK (length(sender) BETWEEN 1 AND 80),
  thread_id text NOT NULL DEFAULT '',
  kind text NOT NULL DEFAULT 'task' CHECK (kind IN ('task', 'message', 'result')),
  payload jsonb NOT NULL CHECK (pg_column_size(payload) <= 100000),
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'leased', 'retry', 'done', 'dead')),
  attempts integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  lease_until timestamptz,
  last_error text,
  idempotency_key text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (agent_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS genius_agent_messages_due ON public.genius_agent_messages (agent_id, next_attempt_at) WHERE status IN ('queued', 'retry', 'leased');
CREATE TABLE IF NOT EXISTS public.genius_agent_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  agent_id text NOT NULL REFERENCES public.genius_agents (id) ON DELETE CASCADE,
  message_id uuid,
  turn_id text,
  capability text,
  status text NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'done', 'failed')),
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  error text
);
CREATE INDEX IF NOT EXISTS genius_agent_runs_by_agent ON public.genius_agent_runs (agent_id, started_at DESC);
ALTER TABLE public.genius_agents ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.genius_agent_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.genius_agent_runs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.genius_agents, public.genius_agent_messages, public.genius_agent_runs FROM anon, authenticated;

CREATE OR REPLACE FUNCTION public.zedue_agent_create(p_id text, p_ws text, p_owner text, p_name text, p_role text, p_allow jsonb, p_limits jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public', 'pg_temp'
AS $$
DECLARE a public.genius_agents;
BEGIN
  INSERT INTO public.genius_agents (id, workspace_id, owner_user_id, name, role, allow, state, max_concurrent, max_turns_per_hour, max_restarts, idle_sleep_seconds)
  VALUES (p_id, p_ws, p_owner, p_name, coalesce(p_role, ''), ARRAY(SELECT jsonb_array_elements_text(coalesce(p_allow, '[]'::jsonb))), 'idle',
          coalesce((p_limits->>'max_concurrent')::int, 1), coalesce((p_limits->>'max_turns_per_hour')::int, 60), coalesce((p_limits->>'max_restarts')::int, 3), coalesce((p_limits->>'idle_sleep_seconds')::int, 300))
  ON CONFLICT (id) DO NOTHING RETURNING * INTO a;
  IF NOT FOUND THEN RETURN jsonb_build_object('created', false); END IF;
  RETURN jsonb_build_object('created', true, 'agent', to_jsonb(a));
END $$;

CREATE OR REPLACE FUNCTION public.zedue_agent_get(p_id text) RETURNS jsonb
LANGUAGE sql SECURITY DEFINER SET search_path TO 'public', 'pg_temp'
AS $$ SELECT to_jsonb(a) FROM public.genius_agents a WHERE id = p_id $$;

CREATE OR REPLACE FUNCTION public.zedue_agent_list(p_ws text) RETURNS jsonb
LANGUAGE sql SECURITY DEFINER SET search_path TO 'public', 'pg_temp'
AS $$ SELECT coalesce(jsonb_agg(to_jsonb(a) ORDER BY a.created_at), '[]'::jsonb) FROM public.genius_agents a WHERE workspace_id = p_ws $$;

-- a stopped or quarantined agent takes no mail; a repeated idempotency key returns the first message
CREATE OR REPLACE FUNCTION public.zedue_agent_send(p_agent text, p_sender text, p_thread text, p_kind text, p_payload jsonb, p_key text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public', 'pg_temp'
AS $$
DECLARE a public.genius_agents; m public.genius_agent_messages;
BEGIN
  SELECT * INTO a FROM public.genius_agents WHERE id = p_agent;
  IF NOT FOUND THEN RETURN jsonb_build_object('queued', false, 'reason', 'no_such_agent'); END IF;
  IF a.state IN ('stopped', 'quarantined') THEN RETURN jsonb_build_object('queued', false, 'reason', a.state); END IF;
  INSERT INTO public.genius_agent_messages (agent_id, workspace_id, sender, thread_id, kind, payload, idempotency_key)
    VALUES (p_agent, a.workspace_id, p_sender, coalesce(p_thread, ''), coalesce(p_kind, 'task'), p_payload, p_key)
    ON CONFLICT (agent_id, idempotency_key) DO NOTHING RETURNING * INTO m;
  IF FOUND THEN RETURN jsonb_build_object('queued', true, 'id', m.id); END IF;
  SELECT * INTO m FROM public.genius_agent_messages WHERE agent_id = p_agent AND idempotency_key = p_key;
  RETURN jsonb_build_object('queued', false, 'duplicate', true, 'id', m.id, 'status', m.status);
END $$;

CREATE OR REPLACE FUNCTION public.zedue_agent_receive(p_agent text, p_limit integer) RETURNS jsonb
LANGUAGE sql SECURITY DEFINER SET search_path TO 'public', 'pg_temp'
AS $$
  WITH taken AS (
    UPDATE public.genius_agent_messages m SET status = 'leased', attempts = m.attempts + 1, lease_until = now() + interval '2 minutes', updated_at = now()
    WHERE m.id IN (
      SELECT id FROM public.genius_agent_messages
      WHERE agent_id = p_agent AND ((status IN ('queued', 'retry') AND next_attempt_at <= now()) OR (status = 'leased' AND lease_until < now()))
      ORDER BY created_at LIMIT greatest(least(coalesce(p_limit, 1), 10), 1) FOR UPDATE SKIP LOCKED)
    RETURNING m.*)
  SELECT coalesce(jsonb_agg(to_jsonb(taken) ORDER BY taken.created_at), '[]'::jsonb) FROM taken
$$;

CREATE OR REPLACE FUNCTION public.zedue_agent_ack(p_msg uuid, p_ok boolean, p_error text) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public', 'pg_temp'
AS $$
DECLARE m public.genius_agent_messages; st text;
BEGIN
  SELECT * INTO m FROM public.genius_agent_messages WHERE id = p_msg FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  st := CASE WHEN p_ok THEN 'done' WHEN m.attempts >= 5 THEN 'dead' ELSE 'retry' END;
  UPDATE public.genius_agent_messages SET status = st, lease_until = NULL, last_error = left(p_error, 500), updated_at = now(),
    next_attempt_at = CASE WHEN st = 'retry' THEN now() + make_interval(mins => power(2, m.attempts)::int) ELSE next_attempt_at END WHERE id = p_msg;
  RETURN st;
END $$;

CREATE OR REPLACE FUNCTION public.zedue_agent_beat(p_agent text) RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path TO 'public', 'pg_temp'
AS $$ UPDATE public.genius_agents SET last_heartbeat_at = now() WHERE id = p_agent RETURNING true $$;

-- compare-and-set: only moves when the agent is still in p_from; waking an agent out of 'failed' counts as a restart
CREATE OR REPLACE FUNCTION public.zedue_agent_set_state(p_agent text, p_from text, p_to text, p_error text) RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path TO 'public', 'pg_temp'
AS $$ UPDATE public.genius_agents SET state = p_to, last_state_at = now(), last_error = coalesce(left(p_error, 500), last_error),
        restarts = CASE WHEN p_from = 'failed' AND p_to = 'waking' THEN restarts + 1 ELSE restarts END,
        last_heartbeat_at = CASE WHEN p_to IN ('waking', 'running', 'idle') THEN now() ELSE last_heartbeat_at END
      WHERE id = p_agent AND state = p_from RETURNING true $$;

CREATE OR REPLACE FUNCTION public.zedue_agent_run_start(p_agent text, p_msg uuid, p_turn text, p_cap text) RETURNS uuid
LANGUAGE sql SECURITY DEFINER SET search_path TO 'public', 'pg_temp'
AS $$ INSERT INTO public.genius_agent_runs (agent_id, message_id, turn_id, capability) VALUES (p_agent, p_msg, p_turn, p_cap) RETURNING id $$;

CREATE OR REPLACE FUNCTION public.zedue_agent_run_finish(p_run uuid, p_ok boolean, p_error text, p_turn text, p_cap text) RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path TO 'public', 'pg_temp'
AS $$ UPDATE public.genius_agent_runs SET status = CASE WHEN p_ok THEN 'done' ELSE 'failed' END, finished_at = now(), error = left(p_error, 500),
        turn_id = coalesce(p_turn, turn_id), capability = coalesce(p_cap, capability) WHERE id = p_run RETURNING true $$;

CREATE OR REPLACE FUNCTION public.zedue_agent_history(p_agent text, p_limit integer) RETURNS jsonb
LANGUAGE sql SECURITY DEFINER SET search_path TO 'public', 'pg_temp'
AS $$ SELECT coalesce(jsonb_agg(to_jsonb(r)), '[]'::jsonb) FROM (SELECT * FROM public.genius_agent_runs WHERE agent_id = p_agent ORDER BY started_at DESC LIMIT greatest(least(coalesce(p_limit, 20), 100), 1)) r $$;

-- everything the supervisor decides on, in one read
CREATE OR REPLACE FUNCTION public.zedue_agent_snapshots(p_ws text) RETURNS jsonb
LANGUAGE sql SECURITY DEFINER SET search_path TO 'public', 'pg_temp'
AS $$
  SELECT coalesce(jsonb_agg(jsonb_build_object(
    'agent', to_jsonb(a),
    'queued', (SELECT count(*) FROM public.genius_agent_messages m WHERE m.agent_id = a.id AND ((m.status IN ('queued', 'retry') AND m.next_attempt_at <= now()) OR (m.status = 'leased' AND m.lease_until < now()))),
    'oldest_queued_s', (SELECT coalesce(extract(epoch FROM now() - min(m.created_at))::int, 0) FROM public.genius_agent_messages m WHERE m.agent_id = a.id AND m.status IN ('queued', 'retry')),
    'running', (SELECT count(*) FROM public.genius_agent_runs r WHERE r.agent_id = a.id AND r.status = 'running' AND r.started_at > now() - interval '5 minutes'),
    'runs_last_hour', (SELECT count(*) FROM public.genius_agent_runs r WHERE r.agent_id = a.id AND r.started_at > now() - interval '1 hour'),
    'failures_last_hour', (SELECT count(*) FROM public.genius_agent_runs r WHERE r.agent_id = a.id AND r.status = 'failed' AND r.started_at > now() - interval '1 hour'),
    'dead_letters', (SELECT count(*) FROM public.genius_agent_messages m WHERE m.agent_id = a.id AND m.status = 'dead'))), '[]'::jsonb)
  FROM public.genius_agents a WHERE p_ws IS NULL OR a.workspace_id = p_ws
$$;

REVOKE ALL ON FUNCTION public.zedue_agent_create(text, text, text, text, text, jsonb, jsonb), public.zedue_agent_get(text), public.zedue_agent_list(text), public.zedue_agent_send(text, text, text, text, jsonb, text), public.zedue_agent_receive(text, integer), public.zedue_agent_ack(uuid, boolean, text), public.zedue_agent_beat(text), public.zedue_agent_set_state(text, text, text, text), public.zedue_agent_run_start(text, uuid, text, text), public.zedue_agent_run_finish(uuid, boolean, text, text, text), public.zedue_agent_history(text, integer), public.zedue_agent_snapshots(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.zedue_agent_create(text, text, text, text, text, jsonb, jsonb), public.zedue_agent_get(text), public.zedue_agent_list(text), public.zedue_agent_send(text, text, text, text, jsonb, text), public.zedue_agent_receive(text, integer), public.zedue_agent_ack(uuid, boolean, text), public.zedue_agent_beat(text), public.zedue_agent_set_state(text, text, text, text), public.zedue_agent_run_start(text, uuid, text, text), public.zedue_agent_run_finish(uuid, boolean, text, text, text), public.zedue_agent_history(text, integer), public.zedue_agent_snapshots(text) TO service_role;
