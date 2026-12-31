-- Rollback of 1030_genius_designs.sql. The app then works as it did before: drafts for 30 minutes, approvals for a day, nothing longer.
-- The saved designs are people's work, so the tables stay (nobody can read them without the functions). Applying 1030 again brings every
-- design back. To erase them for good, after a backup:  drop table public.genius_design_revisions, public.genius_designs;
-- The trigger stays with them on purpose: deleting a conversation must keep deleting its designs.
drop function if exists public.genius_design_save(text, text, text, text, jsonb, integer, jsonb, text, jsonb, text, text, text);
drop function if exists public.genius_design_open(text, text, text, text, integer);
drop function if exists public.genius_designs_list(text, integer);
drop function if exists public.genius_design_delete(text, text);
