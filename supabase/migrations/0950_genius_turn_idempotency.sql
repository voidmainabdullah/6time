-- Genius turn orchestrator: idempotent capability steps (ADR-001). The unique constraint is the guarantee, not convention:
-- a step with the same (workspace, key) can be claimed once; a replay after a crash or resume sees the stored result.
-- Server-side only (service_role).

CREATE TABLE IF NOT EXISTS public.genius_turn_steps (
  workspace_id text NOT NULL,
  idempotency_key text NOT NULL,
  turn_id text NOT NULL,
  capability text NOT NULL,
  status text NOT NULL DEFAULT 'claimed' CHECK (status IN ('claimed', 'done', 'failed')),
  result jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, idempotency_key)
);
ALTER TABLE public.genius_turn_steps ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.genius_turn_steps FROM anon, authenticated;

-- { claimed: true } when this caller now owns the step; otherwise the existing row (status, result) so the caller can replay it
CREATE OR REPLACE FUNCTION public.zedue_turn_claim(p_ws text, p_key text, p_turn text, p_capability text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public', 'pg_temp'
AS $$
DECLARE r public.genius_turn_steps;
BEGIN
  IF p_ws IS NULL OR p_ws = '' OR p_key IS NULL OR p_key = '' THEN RAISE EXCEPTION 'workspace and key are required'; END IF;
  INSERT INTO public.genius_turn_steps (workspace_id, idempotency_key, turn_id, capability) VALUES (p_ws, p_key, p_turn, p_capability)
    ON CONFLICT (workspace_id, idempotency_key) DO NOTHING;
  IF FOUND THEN RETURN jsonb_build_object('claimed', true); END IF;
  -- a failed step, or a claim whose worker died (no finish within 5 minutes), may be taken over; a done step is never re-run
  UPDATE public.genius_turn_steps SET status = 'claimed', turn_id = p_turn, result = NULL, updated_at = now()
    WHERE workspace_id = p_ws AND idempotency_key = p_key AND (status = 'failed' OR (status = 'claimed' AND updated_at < now() - interval '5 minutes'));
  IF FOUND THEN RETURN jsonb_build_object('claimed', true); END IF;
  SELECT * INTO r FROM public.genius_turn_steps WHERE workspace_id = p_ws AND idempotency_key = p_key;
  RETURN jsonb_build_object('claimed', false, 'status', r.status, 'result', r.result, 'turn_id', r.turn_id);
END $$;

CREATE OR REPLACE FUNCTION public.zedue_turn_finish(p_ws text, p_key text, p_status text, p_result jsonb) RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path TO 'public', 'pg_temp'
AS $$ UPDATE public.genius_turn_steps SET status = p_status, result = p_result, updated_at = now()
      WHERE workspace_id = p_ws AND idempotency_key = p_key AND p_status IN ('done', 'failed') RETURNING true $$;

REVOKE ALL ON FUNCTION public.zedue_turn_claim(text, text, text, text), public.zedue_turn_finish(text, text, text, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.zedue_turn_claim(text, text, text, text), public.zedue_turn_finish(text, text, text, jsonb) TO service_role;
