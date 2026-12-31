-- Rollback of 1020_genius_recall.sql. No chat, fact or preference is deleted.
-- After this file run supabase/migrations/1010_genius_threads.sql again (idempotent): it puts back the earlier memory gate.
-- The app then searches and exports the way it did with 1010, and offers neither "forget one fact" nor dated preferences.
drop function if exists public.genius_schema_status();
drop function if exists public.genius_search(text, text, timestamptz, text, bigint, integer);
drop function if exists public.genius_export_manifest(text);
drop function if exists public.genius_fact_forget(uuid, uuid, uuid);
drop function if exists public.genius_fact_correct(uuid, uuid, uuid, text);
do $$ begin
  if to_regprocedure('public.genius_purge_fact(uuid, public.ai_facts)') is not null then drop function public.genius_purge_fact(uuid, public.ai_facts); end if;
end $$;
drop function if exists public.genius_memory_state(uuid, uuid);
drop trigger if exists genius_audit_words on public.ai_audit_log;
drop function if exists public.genius_audit_words();
drop function if exists public.genius_pref_forget(text, text);
drop function if exists public.genius_prefs(text);
drop function if exists public.genius_pref_set(text, text, text, timestamptz, text, text);
-- genius_forget_all and the ledger guard stay on purpose: a person's request to be forgotten must keep working.
