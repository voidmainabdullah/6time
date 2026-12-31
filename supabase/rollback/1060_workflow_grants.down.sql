-- Keep evidence: export genius_workflow_effects first so a rollback cannot cause a replay.
begin;
drop function if exists public.genius_reserve_effect(text, text, uuid);
drop table if exists public.genius_workflow_effects;
drop table if exists public.genius_workflow_grants;
drop table if exists public.genius_workflow_revisions;
commit;
