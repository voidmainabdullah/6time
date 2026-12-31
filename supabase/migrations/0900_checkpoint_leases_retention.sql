-- Durable Genius graph runs: one worker per thread at a time (lease), and retention for checkpoints.
-- Server-side only (service_role), like the other checkpoint functions. The thread id must start with the workspace id.

CREATE TABLE IF NOT EXISTS public.genius_checkpoint_leases (
  thread_id text PRIMARY KEY,
  workspace_id text NOT NULL,
  owner text NOT NULL,
  expires_at timestamptz NOT NULL
);
ALTER TABLE public.genius_checkpoint_leases ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.genius_checkpoint_leases FROM anon, authenticated;

-- true when this owner now holds the lease (free, expired, or already its own); false when another live worker holds it
CREATE OR REPLACE FUNCTION public.zedue_ckpt_claim(p_thread text, p_owner text, p_ttl_seconds integer, p_ws text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public', 'pg_temp'
AS $$
DECLARE got boolean;
BEGIN
  IF p_ws IS NULL OR p_ws = '' OR left(p_thread, length(p_ws) + 1) <> p_ws || ':' THEN RAISE EXCEPTION 'thread must belong to the workspace'; END IF;
  INSERT INTO public.genius_checkpoint_leases AS l (thread_id, workspace_id, owner, expires_at)
    VALUES (p_thread, p_ws, p_owner, now() + make_interval(secs => greatest(p_ttl_seconds, 5)))
  ON CONFLICT (thread_id) DO UPDATE SET owner = excluded.owner, expires_at = excluded.expires_at
    WHERE l.owner = excluded.owner OR l.expires_at < now() AND l.workspace_id = excluded.workspace_id
  RETURNING true INTO got;
  RETURN coalesce(got, false);
END $$;

CREATE OR REPLACE FUNCTION public.zedue_ckpt_release(p_thread text, p_owner text) RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path TO 'public', 'pg_temp'
AS $$ DELETE FROM public.genius_checkpoint_leases WHERE thread_id = p_thread AND owner = p_owner RETURNING true $$;

-- retention: drop checkpoints older than p_max_age, and keep only the newest p_keep per thread; returns how many checkpoints went
CREATE OR REPLACE FUNCTION public.zedue_ckpt_prune(p_max_age interval DEFAULT interval '2 days', p_keep integer DEFAULT 20) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public', 'pg_temp'
AS $$
DECLARE n integer;
BEGIN
  CREATE TEMP TABLE _ckpt_doomed ON COMMIT DROP AS
    SELECT thread_id, checkpoint_ns, checkpoint_id FROM (
      SELECT thread_id, checkpoint_ns, checkpoint_id, created_at,
             row_number() OVER (PARTITION BY thread_id, checkpoint_ns ORDER BY checkpoint_id DESC) AS rn
      FROM public.genius_checkpoints) c
    WHERE c.created_at < now() - p_max_age OR c.rn > greatest(p_keep, 1);
  DELETE FROM public.genius_checkpoint_writes w USING _ckpt_doomed d WHERE w.thread_id = d.thread_id AND w.checkpoint_ns = d.checkpoint_ns AND w.checkpoint_id = d.checkpoint_id;
  DELETE FROM public.genius_checkpoints c USING _ckpt_doomed d WHERE c.thread_id = d.thread_id AND c.checkpoint_ns = d.checkpoint_ns AND c.checkpoint_id = d.checkpoint_id;
  GET DIAGNOSTICS n = ROW_COUNT;
  DELETE FROM public.genius_checkpoint_leases WHERE expires_at < now() - interval '1 day';
  RETURN n;
END $$;

REVOKE ALL ON FUNCTION public.zedue_ckpt_claim(text, text, integer, text), public.zedue_ckpt_release(text, text), public.zedue_ckpt_prune(interval, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.zedue_ckpt_claim(text, text, integer, text), public.zedue_ckpt_release(text, text), public.zedue_ckpt_prune(interval, integer) TO service_role;
