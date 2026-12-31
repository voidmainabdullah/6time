-- Rollback of 1040_genius_files.sql. The app then reads attached text as before and keeps no originals.
-- Run migrations 1020 and 1030 again right after this: they bring back their own versions of genius_pref_forget and genius_design_delete.
-- (genius_purge_derived keeps the version of 1040: it removes more of a deleted chat, never less.)
--
-- Stays on purpose: the tables with their rows, the triggers, the marks, and the rule on the bucket. Files are people's work, and deleting a
-- chat must keep deleting its files; objects wait in storage_purges until 1040 is applied again and the server removes them. Applying 1040
-- again brings every file back. To erase the files for good, after a backup:  delete from public.genius_files;  then let the server empty
-- storage_purges, and only then drop the two tables.
drop function if exists public.genius_file_access(uuid, uuid);
drop function if exists public.genius_file_begin(uuid, text, text, text, text);
drop function if exists public.genius_file_attach(uuid, text, text, uuid, text, text, text);
drop function if exists public.genius_file_open(text, uuid);
drop function if exists public.genius_files_list(text, text, uuid, integer);
drop function if exists public.genius_file_delete(text, uuid);
drop function if exists public.genius_files_sweep(integer);
drop function if exists public.genius_purge_done(text, jsonb);
drop function if exists public.genius_files_check(integer);
drop function if exists public.genius_designs_export(text, timestamptz, text, integer, integer);
drop function if exists public.genius_prefs_export(text, timestamptz, uuid, integer);
drop function if exists public.genius_deletion_journal(timestamptz);
drop function if exists public.genius_reapply_deletions(jsonb);
