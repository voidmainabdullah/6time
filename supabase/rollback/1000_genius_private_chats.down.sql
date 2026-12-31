-- Rollback of 1000_genius_private_chats.sql. No data is touched. Prefer fixing forward.
--
-- WARNING: this makes every saved Genius chat document readable again by all members of its workspace. It refuses to run until the person
-- running it says so, in the same session:
--    set genius.accept_chat_exposure = 'yes';
--
-- Run it in ONE transaction together with supabase/migrations/0500_crm_data.sql, which is idempotent and puts back the earlier versions of
-- crm_object_upsert, crm_object_delete, crm_get_object, crm_snapshot, crm_changes_since and the two read policies. Between the two, reading
-- crm_objects fails (nothing is shown) instead of showing private chats.
--
-- The app notices by itself: crm_private_chat_id is how it asks whether chats are private, so without it no new message is written into the
-- shared document and "New chat" is off. To put privacy back, run 1000 again (and 1010 after it); both keep what is there.
do $$
begin
  if coalesce(current_setting('genius.accept_chat_exposure', true), '') <> 'yes' then
    raise exception 'Refused: this would let every workspace member read the saved Genius chats. Read the comment at the top of this file.';
  end if;
end $$;
drop trigger if exists crm_objects_private_chat_guard on public.crm_objects;
drop function if exists public.crm_private_chat_guard();
drop function if exists public.crm_private_chat_id(uuid);
