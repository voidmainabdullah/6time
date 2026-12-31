-- Rollback of 1010_genius_threads.sql.
--
-- The app does not need this to go back: publish the older build, or set GENIUS_THREADS=off, and it uses the old single chat document again.
-- Conversations written meanwhile stay in their tables.
--
-- 1. Carry the newest conversation of every person back into the old document (newer messages are kept, up to what one document holds):
select public.genius_project_to_legacy();
-- 2. Stop the memory gate (memory writes behave as before 1010):
do $$
declare t text;
begin
  foreach t in array array['ai_conversations', 'ai_summaries', 'ai_facts', 'ai_qa_cache', 'ai_knowledge'] loop
    if to_regclass('public.' || t) is not null then
      execute format('drop trigger if exists genius_memory_gate on public.%I', t);
    end if;
  end loop;
end $$;
-- 3. The tables are left in place on purpose: dropping them deletes conversations for good. Only after an export, and only by hand:
--    drop table public.genius_thread_state, public.genius_turn_requests, public.genius_messages, public.genius_thread_members, public.genius_threads, public.genius_memory_prefs, public.genius_tombstones;
