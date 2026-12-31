-- Server-held Studio drafts (ADR-001, staged removal of the browser pipeline). A draft is a design a person is refining before it is
-- approved: one row per (workspace, user, proposal), versioned for optimistic concurrency, expiring. Nothing here changes a CRM; it
-- only stores the draft so the server can refine it. Server-side only (service_role); the user id comes from the verified session.

CREATE TABLE IF NOT EXISTS public.genius_drafts (
  workspace_id text NOT NULL,
  user_id text NOT NULL,
  proposal_id text NOT NULL,
  blueprint jsonb NOT NULL,
  state text NOT NULL DEFAULT 'draft' CHECK (state IN ('draft', 'validated', 'discarded')),
  version integer NOT NULL DEFAULT 1,
  updated_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL DEFAULT now() + interval '30 minutes',
  PRIMARY KEY (workspace_id, user_id, proposal_id),
  CONSTRAINT genius_drafts_size CHECK (pg_column_size(blueprint) <= 600000)
);
ALTER TABLE public.genius_drafts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.genius_drafts FROM anon, authenticated;

-- { ok: true, version } when stored; { ok: false, version: current } when p_expected is not the stored version (someone else saved)
CREATE OR REPLACE FUNCTION public.zedue_draft_put(p_ws text, p_user text, p_id text, p_blueprint jsonb, p_state text, p_expected integer) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public', 'pg_temp'
AS $$
DECLARE cur integer;
BEGIN
  IF coalesce(p_ws, '') = '' OR coalesce(p_user, '') = '' OR coalesce(p_id, '') = '' THEN RAISE EXCEPTION 'workspace, user and proposal are required'; END IF;
  SELECT version INTO cur FROM public.genius_drafts WHERE workspace_id = p_ws AND user_id = p_user AND proposal_id = p_id AND expires_at > now();
  IF cur IS NULL THEN
    IF coalesce(p_expected, 0) <> 0 THEN RETURN jsonb_build_object('ok', false, 'version', 0); END IF;
    INSERT INTO public.genius_drafts (workspace_id, user_id, proposal_id, blueprint, state) VALUES (p_ws, p_user, p_id, p_blueprint, coalesce(p_state, 'draft'))
      ON CONFLICT (workspace_id, user_id, proposal_id) DO UPDATE SET blueprint = excluded.blueprint, state = excluded.state, version = 1, updated_at = now(), expires_at = now() + interval '30 minutes';
    RETURN jsonb_build_object('ok', true, 'version', 1);
  END IF;
  IF p_expected IS DISTINCT FROM cur THEN RETURN jsonb_build_object('ok', false, 'version', cur); END IF;
  UPDATE public.genius_drafts SET blueprint = p_blueprint, state = coalesce(p_state, state), version = cur + 1, updated_at = now(), expires_at = now() + interval '30 minutes'
    WHERE workspace_id = p_ws AND user_id = p_user AND proposal_id = p_id;
  RETURN jsonb_build_object('ok', true, 'version', cur + 1);
END $$;

CREATE OR REPLACE FUNCTION public.zedue_draft_get(p_ws text, p_user text, p_id text) RETURNS jsonb
LANGUAGE sql SECURITY DEFINER SET search_path TO 'public', 'pg_temp'
AS $$ SELECT to_jsonb(d) - 'user_id' FROM public.genius_drafts d WHERE workspace_id = p_ws AND user_id = p_user AND proposal_id = p_id AND expires_at > now() AND state <> 'discarded' $$;

CREATE OR REPLACE FUNCTION public.zedue_draft_discard(p_ws text, p_user text, p_id text) RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path TO 'public', 'pg_temp'
AS $$ UPDATE public.genius_drafts SET state = 'discarded', updated_at = now() WHERE workspace_id = p_ws AND user_id = p_user AND proposal_id = p_id RETURNING true $$;

CREATE OR REPLACE FUNCTION public.zedue_draft_prune() RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public', 'pg_temp'
AS $$ DECLARE n integer; BEGIN DELETE FROM public.genius_drafts WHERE expires_at < now() - interval '1 day'; GET DIAGNOSTICS n = ROW_COUNT; RETURN n; END $$;

REVOKE ALL ON FUNCTION public.zedue_draft_put(text, text, text, jsonb, text, integer), public.zedue_draft_get(text, text, text), public.zedue_draft_discard(text, text, text), public.zedue_draft_prune() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.zedue_draft_put(text, text, text, jsonb, text, integer), public.zedue_draft_get(text, text, text), public.zedue_draft_discard(text, text, text), public.zedue_draft_prune() TO service_role;
