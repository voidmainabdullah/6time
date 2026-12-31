-- Zedue 1040: the original files of a chat, complete exports, and deletions that can be applied again after a restore.
--
-- The bytes stay where cloud files already are: the private bucket `user-files`, counted by the quota of 0004. New is only what a chat needs to
-- know about them, and a list of objects that still have to be removed from the bucket (the database cannot remove them itself).
--
--   genius_files        which stored file belongs to which conversation, with its version and checksum
--   storage_purges      objects whose file was deleted; the server removes them and then takes them off this list
--
-- Tables are granted to nobody. What a person may do goes through functions that run as them; what only the server may do takes the user id
-- the server has verified, and checks that person's access again.
-- Additive and idempotent. Requires 0004, 0300, 0450, 0850, 1010, 1020 and 1030. Rollback: supabase/rollback/1040_genius_files.down.sql

alter table public.genius_tombstones drop constraint if exists genius_tombstones_kind_check;
alter table public.genius_tombstones add constraint genius_tombstones_kind_check check (kind in ('thread', 'memory', 'file', 'design', 'pref'));
create index if not exists genius_tombstones_thread_idx on public.genius_tombstones (ref) where kind = 'thread';

create table if not exists public.genius_files (
  file_id uuid primary key references public.user_files (id) on delete cascade,
  workspace_id text not null references public.workspaces (id) on delete cascade,
  -- no foreign key: a file is stored a moment before the first message of a new conversation is
  thread_id text not null check (thread_id ~ '^[A-Za-z0-9_-]{8,60}$'),
  owner_id uuid not null references auth.users (id) on delete cascade,
  name text not null check (length(name) between 1 and 200),
  kind text not null check (kind ~ '^[a-z]{2,10}$'),
  sha256 text not null check (sha256 ~ '^[0-9a-f]{64}$'),
  version integer not null check (version > 0),
  created_at timestamptz not null default now(),
  unique (workspace_id, thread_id, owner_id, name, sha256),
  unique (workspace_id, thread_id, owner_id, name, version)
);
create index if not exists genius_files_owner_idx on public.genius_files (workspace_id, owner_id, file_id);

create table if not exists public.storage_purges (
  bucket text not null,
  object_path text not null,
  queued_at timestamptz not null default now(),
  tried_at timestamptz,
  attempts integer not null default 0,
  primary key (bucket, object_path)
);

alter table public.genius_files enable row level security;
alter table public.storage_purges enable row level security;
revoke all on public.genius_files, public.storage_purges from public, anon, authenticated;

-- ---------------------------------------------------------------- deleting reaches the bytes
/** however a file goes (its owner, its chat, its workspace, its account, an upload that never finished): its object is put on the list */
create or replace function public.genius_queue_purge()
returns trigger language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if tg_op = 'DELETE' or (new.status = 'deleted' and old.status <> 'deleted') then
    insert into public.storage_purges (bucket, object_path) values (old.bucket, old.object_path) on conflict do nothing;
    if tg_op = 'UPDATE' then
      delete from public.genius_files where file_id = old.id;
    end if;
  end if;
  return null;
end;
$$;
drop trigger if exists genius_queue_purge on public.user_files;
create trigger genius_queue_purge after update of status or delete on public.user_files for each row execute function public.genius_queue_purge();

/** a chat file that goes gives its space back, and leaves a mark without its name */
create or replace function public.genius_file_gone()
returns trigger language plpgsql security definer set search_path = public, pg_temp as $$
begin
  insert into public.genius_tombstones (user_id, kind, ref) values (old.owner_id, 'file', old.file_id::text) on conflict (user_id, kind, ref) do nothing;
  perform public.delete_user_file(old.owner_id, old.file_id);
  return null;
end;
$$;
drop trigger if exists genius_file_gone on public.genius_files;
create trigger genius_file_gone after delete on public.genius_files for each row execute function public.genius_file_gone();

create or replace function public.genius_files_with_thread()
returns trigger language plpgsql security definer set search_path = public, pg_temp as $$
begin
  delete from public.genius_files where workspace_id = old.workspace_id and thread_id = old.id;
  return null;
end;
$$;
drop trigger if exists genius_files_with_thread on public.genius_threads;
create trigger genius_files_with_thread after delete on public.genius_threads for each row execute function public.genius_files_with_thread();

/** a deleted message takes its files along, unless another message still shows them */
create or replace function public.genius_files_with_message()
returns trigger language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if old.deleted_at is null and new.deleted_at is not null and jsonb_typeof(old.payload -> 'files') = 'array' then
    delete from public.genius_files f where f.workspace_id = old.workspace_id and f.thread_id = old.thread_id and f.owner_id = old.actor_id
      and exists (select 1 from jsonb_array_elements(old.payload -> 'files') x where x ->> 'id' = f.file_id::text)
      and not exists (select 1 from public.genius_messages m where m.workspace_id = old.workspace_id and m.thread_id = old.thread_id and m.deleted_at is null
        and m.payload -> 'files' @> jsonb_build_array(jsonb_build_object('id', f.file_id::text)));
  end if;
  return null;
end;
$$;
drop trigger if exists genius_files_with_message on public.genius_messages;
create trigger genius_files_with_message after update of deleted_at on public.genius_messages for each row execute function public.genius_files_with_message();

-- ---------------------------------------------------------------- who may do what
/** owner, editor or viewer of the conversation; null: no access. One that is not saved yet belongs to whoever writes in it */
create or replace function public.genius_file_role(p_user uuid, p_workspace text, p_thread text)
returns text language sql stable security definer set search_path = public, pg_temp as $$
  select case when not public.crm_has_permission(p_workspace, 'workspace.read', p_user) or not public.crm_is_member(p_workspace, p_user) then null
    when exists (select 1 from public.genius_threads where workspace_id = p_workspace and id = p_thread) then public.genius_thread_role(p_workspace, p_thread, p_user)
    else 'owner' end;
$$;
create or replace function public.genius_file_readable(p_user uuid, f public.genius_files)
returns boolean language sql stable security definer set search_path = public, pg_temp as $$
  select public.genius_file_role(p_user, f.workspace_id, f.thread_id) is not null
    and (f.owner_id = p_user or exists (select 1 from public.genius_threads where workspace_id = f.workspace_id and id = f.thread_id));
$$;
/** server only: may this person still read this stored file? Files that belong to no chat are not judged here */
create or replace function public.genius_file_access(p_user uuid, p_file uuid)
returns boolean language sql stable security definer set search_path = public, pg_temp as $$
  select coalesce((select public.genius_file_readable(p_user, f) from public.genius_files f where f.file_id = p_file), true);
$$;
/** the bucket's own rule let the uploader read directly for ever; for a chat file, access to the chat is needed as well */
create or replace function public.genius_object_visible(p_name text)
returns boolean language sql stable security definer set search_path = public, pg_temp as $$
  select coalesce((select public.genius_file_readable(auth.uid(), f) from public.genius_files f join public.user_files u on u.id = f.file_id where u.object_path = p_name), true);
$$;
drop policy if exists "genius chat files need the chat" on storage.objects;
create policy "genius chat files need the chat" on storage.objects as restrictive for select to authenticated
  using (bucket_id <> 'user-files' or public.genius_object_visible(name));

create or replace function public.genius_file_json(f public.genius_files, u public.user_files, p_user uuid)
returns jsonb language sql stable set search_path = public, pg_temp as $$
  select jsonb_build_object('id', f.file_id, 'threadId', f.thread_id, 'name', f.name, 'kind', f.kind, 'mime', u.mime_type, 'size', u.size_bytes, 'sha256', f.sha256, 'version', f.version, 'at', f.created_at, 'mine', f.owner_id = p_user);
$$;

-- ---------------------------------------------------------------- storing (server only)
/** before any byte is stored: may this person add a file here, and is exactly this file here already? */
create or replace function public.genius_file_begin(p_user uuid, p_workspace text, p_thread text, p_name text, p_sha256 text)
returns jsonb language plpgsql stable security definer set search_path = public, pg_temp as $$
declare r text := public.genius_file_role(p_user, p_workspace, p_thread);
begin
  if r is null then return jsonb_build_object('ok', false, 'code', 'not_found'); end if;
  if r = 'viewer' then return jsonb_build_object('ok', false, 'code', 'forbidden'); end if;
  if exists (select 1 from public.genius_tombstones where kind = 'thread' and ref = p_workspace || '/' || p_thread) then
    return jsonb_build_object('ok', false, 'code', 'thread_deleted');
  end if;
  return jsonb_build_object('ok', true, 'existing', (select public.genius_file_json(f, u, p_user) from public.genius_files f join public.user_files u on u.id = f.file_id
    where f.workspace_id = p_workspace and f.thread_id = p_thread and f.owner_id = p_user and f.name = p_name and f.sha256 = p_sha256 and u.status = 'ready'));
end;
$$;

/**
 * The bytes are in the bucket: from here on the file exists, counts, and belongs to the conversation; all of it or nothing. Access is checked
 * again, because uploading takes time. The same file sent twice at once becomes one: the second caller gets the first one's file back.
 */
create or replace function public.genius_file_attach(p_user uuid, p_workspace text, p_thread text, p_file uuid, p_name text, p_kind text, p_sha256 text)
returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare
  b jsonb;
  done jsonb;
  f public.genius_files;
begin
  perform pg_advisory_xact_lock(hashtextextended(p_workspace || '/' || p_thread || '/' || p_user::text, 1040));
  -- a deletion of the conversation that is running now either waits for this file and takes it along, or is seen by the check below
  perform 1 from public.genius_threads where workspace_id = p_workspace and id = p_thread for share;
  b := public.genius_file_begin(p_user, p_workspace, p_thread, p_name, p_sha256);
  if not (b ->> 'ok')::boolean or jsonb_typeof(b -> 'existing') = 'object' then
    return b;
  end if;
  done := public.finalize_upload(p_user, p_file);
  if not (done ->> 'ok')::boolean then
    return jsonb_build_object('ok', false, 'code', 'upload_expired');
  end if;
  insert into public.genius_files (file_id, workspace_id, thread_id, owner_id, name, kind, sha256, version)
  values (p_file, p_workspace, p_thread, p_user, p_name, p_kind, p_sha256, (select coalesce(max(version), 0) + 1 from public.genius_files where workspace_id = p_workspace and thread_id = p_thread and owner_id = p_user and name = p_name))
  returning * into f;
  return jsonb_build_object('ok', true, 'file', (select public.genius_file_json(f, u, p_user) from public.user_files u where u.id = p_file));
end;
$$;

-- ---------------------------------------------------------------- reading and deleting (as the person)
/** one file with the place of its object. Asked again for every single download, so taking access away works at once */
create or replace function public.genius_file_open(p_workspace text, p_file uuid)
returns jsonb language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  uid uuid := public.crm_require_permission(p_workspace, 'workspace.read');
  r jsonb;
begin
  select public.genius_file_json(f, u, uid) || jsonb_build_object('bucket', u.bucket, 'path', u.object_path) into r from public.genius_files f join public.user_files u on u.id = f.file_id
  where f.workspace_id = p_workspace and f.file_id = p_file and u.status = 'ready' and public.genius_file_readable(uid, f);
  if r is null then
    perform public.crm_raise('ZD404', 'not_found', jsonb_build_object('entity', 'file'), 'That file does not exist, or it was deleted.');
  end if;
  return r;
end;
$$;

/** the files of one conversation, or (for the export) every file this person added in the workspace; the next page starts after the last id */
create or replace function public.genius_files_list(p_workspace text, p_thread text default null, p_after uuid default null, p_limit integer default 500)
returns jsonb language plpgsql stable security definer set search_path = public, pg_temp as $$
declare uid uuid := public.crm_require_permission(p_workspace, 'workspace.read');
begin
  return (select coalesce(jsonb_agg(x.j order by x.file_id), '[]'::jsonb) from (
    select f.file_id, public.genius_file_json(f, u, uid) as j from public.genius_files f join public.user_files u on u.id = f.file_id
    where f.workspace_id = p_workspace and u.status = 'ready' and (p_after is null or f.file_id > p_after)
      and case when p_thread is null then f.owner_id = uid else f.thread_id = p_thread end and public.genius_file_readable(uid, f)
    order by f.file_id limit least(greatest(coalesce(p_limit, 500), 1), 500)) x);
end;
$$;

/** by whoever added it, or by the owner of the conversation */
create or replace function public.genius_file_delete(p_workspace text, p_file uuid)
returns boolean language plpgsql security definer set search_path = public, pg_temp as $$
declare uid uuid := public.crm_require_permission(p_workspace, 'workspace.read');
begin
  delete from public.genius_files f where f.workspace_id = p_workspace and f.file_id = p_file and public.genius_file_readable(uid, f)
    and (f.owner_id = uid or public.genius_thread_role(f.workspace_id, f.thread_id, uid) = 'owner');
  return found;
end;
$$;

-- ---------------------------------------------------------------- cleaning up (server only)
/**
 * Uploads that never finished (an hour) and files whose conversation was never saved (a day) are given up; then the next objects to remove
 * from the bucket. An object stays on the list until genius_purge_done, so a worker that stops half way loses nothing.
 */
create or replace function public.genius_files_sweep(p_limit integer default 100)
returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare r record; stale integer := 0; orphans integer; items jsonb;
begin
  for r in select id, owner_id from public.user_files where status = 'pending' and created_at < now() - interval '1 hour' order by created_at limit 500 loop
    perform public.abort_upload(r.owner_id, r.id);
    stale := stale + 1;
  end loop;
  delete from public.genius_files f where f.created_at < now() - interval '1 day' and not exists (select 1 from public.genius_threads t where t.workspace_id = f.workspace_id and t.id = f.thread_id);
  get diagnostics orphans = row_count;
  with next as (
    select bucket, object_path from public.storage_purges order by tried_at nulls first, queued_at limit least(greatest(coalesce(p_limit, 100), 1), 500) for update skip locked
  ), claimed as (
    update public.storage_purges p set tried_at = now(), attempts = attempts + 1 from next n where p.bucket = n.bucket and p.object_path = n.object_path returning p.bucket, p.object_path
  ) select coalesce(jsonb_agg(jsonb_build_object('bucket', bucket, 'path', object_path)), '[]'::jsonb) into items from claimed;
  return jsonb_build_object('stale', stale, 'orphans', orphans, 'purge', items);
end;
$$;
create or replace function public.genius_purge_done(p_bucket text, p_paths jsonb)
returns integer language sql security definer set search_path = public, pg_temp as $$
  with d as (delete from public.storage_purges where bucket = p_bucket and object_path in (select jsonb_array_elements_text(p_paths)) returning 1) select count(*)::integer from d;
$$;

/** after a restore: files whose object is missing, and objects no file knows. Only reported; an unknown object may be newer than the backup */
create or replace function public.genius_files_check(p_limit integer default 500)
returns jsonb language sql stable security definer set search_path = public, pg_temp as $$
  with missing as (select u.id, u.object_path from public.user_files u where u.status = 'ready' and not exists (select 1 from storage.objects o where o.bucket_id = u.bucket and o.name = u.object_path)),
  strange as (select o.name from storage.objects o where o.bucket_id = 'user-files' and not exists (select 1 from public.user_files u where u.object_path = o.name) and not exists (select 1 from public.storage_purges p where p.object_path = o.name))
  select jsonb_build_object('missing', (select count(*) from missing), 'unknown', (select count(*) from strange),
    'missingFiles', (select coalesce(jsonb_agg(jsonb_build_object('id', x.id, 'path', x.object_path)), '[]'::jsonb) from (select * from missing order by id limit p_limit) x),
    'unknownObjects', (select coalesce(jsonb_agg(x.name), '[]'::jsonb) from (select * from strange order by name limit p_limit) x));
$$;

-- ---------------------------------------------------------------- deletions that were missing something
/** the AI memory names a chat "geni:<workspace>:<chat>": 1010 only removed the copies of the one called "main" */
create or replace function public.genius_purge_derived(p_user uuid, p_workspace text)
returns integer language plpgsql security definer set search_path = public, pg_temp as $$
declare n integer := 0; k integer; chats text := 'geni:' || p_workspace || ':'; studio text := 'studio:' || p_workspace;
begin
  if to_regclass('public.ai_conversations') is null then
    return 0;
  end if;
  delete from public.ai_conversations where tenant_id = p_user and user_id = p_user and (starts_with(conversation_ref, chats) or conversation_ref = studio or starts_with(conversation_ref, studio || ':')); get diagnostics k = row_count; n := n + k;
  delete from public.ai_summaries where tenant_id = p_user and user_id = p_user and (starts_with(conversation_ref, chats) or conversation_ref = studio or starts_with(conversation_ref, studio || ':')); get diagnostics k = row_count; n := n + k;
  delete from public.ai_qa_cache where tenant_id = p_user and user_id = p_user; get diagnostics k = row_count; n := n + k;
  return n;
end;
$$;

/** a deleted design leaves a mark, so that a page that still has it open cannot save it back */
create or replace function public.genius_design_delete(p_workspace text, p_id text)
returns boolean language plpgsql security definer set search_path = public, pg_temp as $$
declare uid uuid := public.crm_require_permission(p_workspace, 'workspace.read');
begin
  delete from public.genius_designs where workspace_id = p_workspace and user_id = uid and id = p_id;
  if not found then return false; end if;
  insert into public.genius_tombstones (user_id, kind, ref) values (uid, 'design', p_workspace || '/' || p_id) on conflict (user_id, kind, ref) do update set deleted_at = now();
  return true;
end;
$$;
create or replace function public.genius_design_stays_deleted()
returns trigger language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if exists (select 1 from public.genius_tombstones where user_id = new.user_id and kind = 'design' and ref = new.workspace_id || '/' || new.id) then
    perform public.crm_raise('ZD404', 'design_deleted', jsonb_build_object('entity', 'design'), 'This design was deleted.');
  end if;
  return new;
end;
$$;
drop trigger if exists genius_design_stays_deleted on public.genius_designs;
create trigger genius_design_stays_deleted before insert on public.genius_designs for each row execute function public.genius_design_stays_deleted();

create or replace function public.genius_pref_forget(p_workspace text, p_key text)
returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare uid uuid := public.crm_require_permission(p_workspace, 'workspace.read'); n integer;
begin
  perform set_config('genius.forgetting', 'yes', true);
  delete from public.memstrata_facts where workspace_id = p_workspace and subject = 'member:' || uid::text and predicate = p_key; get diagnostics n = row_count;
  perform set_config('genius.forgetting', '', true);
  if n > 0 then
    insert into public.genius_tombstones (user_id, kind, ref) values (uid, 'pref', p_workspace || '/' || p_key) on conflict (user_id, kind, ref) do update set deleted_at = clock_timestamp();
  end if;
  return jsonb_build_object('forgotten', n);
end;
$$;

-- ---------------------------------------------------------------- complete exports of what only had a short list
/** every revision of every design of this person here, up to `p_until` */
create or replace function public.genius_designs_export(p_workspace text, p_until timestamptz, p_after_id text default null, p_after_revision integer default 0, p_limit integer default 25)
returns jsonb language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  uid uuid := public.crm_require_permission(p_workspace, 'workspace.read');
  n integer := least(greatest(coalesce(p_limit, 25), 1), 100);
  items jsonb;
begin
  select coalesce(jsonb_agg(jsonb_build_object('designId', x.design_id, 'title', x.title, 'kind', x.kind, 'state', x.state, 'threadId', x.thread_id, 'revision', x.revision, 'instruction', x.instruction, 'at', x.created_at, 'content', x.content)
    order by x.design_id collate "C", x.revision), '[]'::jsonb) into items from (
    select r.*, d.title, d.kind, d.state, d.thread_id from public.genius_design_revisions r join public.genius_designs d on d.workspace_id = r.workspace_id and d.user_id = r.user_id and d.id = r.design_id
    where r.workspace_id = p_workspace and r.user_id = uid and r.created_at <= p_until and (p_after_id is null or (r.design_id collate "C", r.revision) > (p_after_id collate "C", coalesce(p_after_revision, 0)))
    order by r.design_id collate "C", r.revision limit n) x;
  return jsonb_build_object('designs', items, 'next', case when jsonb_array_length(items) = n then jsonb_build_object('id', items -> -1 ->> 'designId', 'revision', (items -> -1 ->> 'revision')::integer) end);
end;
$$;
/** every dated preference of this person here, those that were replaced as well */
create or replace function public.genius_prefs_export(p_workspace text, p_until timestamptz, p_after uuid default null, p_limit integer default 500)
returns jsonb language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  uid uuid := public.crm_require_permission(p_workspace, 'workspace.read');
  n integer := least(greatest(coalesce(p_limit, 500), 1), 500);
  items jsonb;
begin
  select coalesce(jsonb_agg(jsonb_build_object('id', x.id, 'key', x.predicate, 'value', x.value, 'from', x.valid_from, 'to', x.valid_to, 'said', x.recorded_from, 'replaced', x.recorded_to) order by x.id), '[]'::jsonb) into items from (
    select * from public.memstrata_facts f where f.workspace_id = p_workspace and f.subject = 'member:' || uid::text and f.recorded_from <= p_until and (p_after is null or f.id > p_after) order by f.id limit n) x;
  return jsonb_build_object('preferences', items, 'next', case when jsonb_array_length(items) = n then items -> -1 -> 'id' end);
end;
$$;

-- ---------------------------------------------------------------- after a restore (database owner and server only)
/** what was deleted, forgotten, switched off or taken away since a moment: ids and times, no content. Keep it outside the database it describes */
create or replace function public.genius_deletion_journal(p_since timestamptz default '-infinity')
returns jsonb language sql stable security definer set search_path = public, pg_temp as $$
  select jsonb_build_object('at', now(), 'since', p_since,
    'deleted', (select coalesce(jsonb_agg(jsonb_build_object('user', d.user_id, 'kind', d.kind, 'ref', d.ref, 'at', d.deleted_at) order by d.deleted_at), '[]'::jsonb) from public.genius_tombstones d where d.deleted_at >= p_since),
    'memoryOff', (select coalesce(jsonb_agg(p.user_id), '[]'::jsonb) from public.genius_memory_prefs p where p.memory_off),
    'accounts', (select coalesce(jsonb_agg(u.id), '[]'::jsonb) from auth.users u),
    -- who has access now, all of it: whoever is not named here lost it, and a role that was lowered is lowered again
    'members', (select coalesce(jsonb_agg(jsonb_build_object('workspace', m.workspace_id, 'user', m.user_id, 'role', m.role, 'status', m.status)), '[]'::jsonb) from public.workspace_members m),
    'shares', (select coalesce(jsonb_agg(jsonb_build_object('workspace', s.workspace_id, 'thread', s.thread_id, 'user', s.user_id, 'role', s.role)), '[]'::jsonb) from public.genius_thread_members s));
$$;

/** does all of it again in a restored database. A second run changes nothing; what a person said after the deletion is not touched */
create or replace function public.genius_reapply_deletions(p_journal jsonb)
returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare
  j jsonb; u uuid; k text; r text; cut timestamptz; ws text; rest text; n integer := 0; gone integer := 0; shares integer := 0; roles integer := 0; c integer; t text;
begin
  perform set_config('genius.forgetting', 'yes', true);
  -- access is only ever taken away or changed to what it was; nobody is added. A journal without these lists changes no access
  if jsonb_typeof(p_journal -> 'members') = 'array' then
    delete from public.workspace_members m where not exists (select 1 from jsonb_array_elements(p_journal -> 'members') x where x ->> 'workspace' = m.workspace_id and x ->> 'user' = m.user_id::text);
    get diagnostics c = row_count; gone := gone + c;
    update public.workspace_members m set role = x ->> 'role', status = x ->> 'status' from jsonb_array_elements(p_journal -> 'members') x
    where x ->> 'workspace' = m.workspace_id and x ->> 'user' = m.user_id::text and (m.role, m.status) is distinct from (x ->> 'role', x ->> 'status');
    get diagnostics c = row_count; roles := roles + c;
  end if;
  if jsonb_typeof(p_journal -> 'shares') = 'array' then
    delete from public.genius_thread_members s where not exists (select 1 from jsonb_array_elements(p_journal -> 'shares') x where x ->> 'workspace' = s.workspace_id and x ->> 'thread' = s.thread_id and x ->> 'user' = s.user_id::text);
    get diagnostics shares = row_count;
    update public.genius_thread_members s set role = x ->> 'role' from jsonb_array_elements(p_journal -> 'shares') x
    where x ->> 'workspace' = s.workspace_id and x ->> 'thread' = s.thread_id and x ->> 'user' = s.user_id::text and s.role is distinct from x ->> 'role';
    get diagnostics c = row_count; roles := roles + c;
  end if;
  insert into public.genius_memory_prefs (user_id, memory_off) select x::uuid, true from jsonb_array_elements_text(coalesce(p_journal -> 'memoryOff', '[]'::jsonb)) x where exists (select 1 from auth.users a where a.id = x::uuid)
  on conflict (user_id) do update set memory_off = true, updated_at = now() where not genius_memory_prefs.memory_off;
  for j in select * from jsonb_array_elements(coalesce(p_journal -> 'deleted', '[]'::jsonb)) loop
    u := (j ->> 'user')::uuid; k := j ->> 'kind'; r := j ->> 'ref'; cut := (j ->> 'at')::timestamptz; ws := split_part(r, '/', 1); rest := substr(r, length(ws) + 2);
    -- this backup already knew about it
    continue when exists (select 1 from public.genius_tombstones d where d.user_id = u and d.kind = k and d.ref = r and d.deleted_at >= cut);
    insert into public.genius_tombstones (user_id, kind, ref, deleted_at) values (u, k, r, cut) on conflict (user_id, kind, ref) do update set deleted_at = excluded.deleted_at;
    n := n + 1;
    if k = 'thread' then
      if exists (select 1 from public.genius_threads where workspace_id = ws and id = rest and owner_id = u and source = 'legacy') or rest like 'legacy\_%' then
        delete from public.crm_objects where workspace_id = ws and kind = 'studio' and id = public.crm_private_chat_id(u) and created_by = u;
      end if;
      delete from public.genius_threads where workspace_id = ws and id = rest and owner_id = u;
      perform public.genius_purge_derived(u, ws);
    elsif k = 'file' then
      perform public.delete_user_file(u, r::uuid);
    elsif k = 'design' then
      delete from public.genius_designs where workspace_id = ws and user_id = u and id = rest;
    elsif k = 'pref' then
      delete from public.memstrata_facts where workspace_id = ws and subject = 'member:' || u::text and predicate = rest and recorded_from <= cut;
    elsif r = 'all' then
      foreach t in array array['ai_conversations', 'ai_summaries', 'ai_facts', 'ai_knowledge', 'ai_qa_cache', 'ai_audit_log'] loop
        execute format('delete from public.%I where user_id = $1 and created_at <= $2', t) using u, cut;
      end loop;
      delete from public.memstrata_facts where subject = 'member:' || u::text and recorded_from <= cut;
    elsif starts_with(r, 'ws:') then
      perform public.genius_purge_derived(u, substr(r, 4));
    elsif starts_with(r, 'fact:') then
      perform public.genius_purge_fact(u, f) from public.ai_facts f where f.user_id = u and f.kind = split_part(r, ':', 2) and f.key = substr(r, length('fact:' || split_part(r, ':', 2)) + 2) and f.updated_at <= cut;
      delete from public.ai_facts f where f.user_id = u and f.kind = split_part(r, ':', 2) and f.key = substr(r, length('fact:' || split_part(r, ':', 2)) + 2) and f.updated_at <= cut;
    end if;
  end loop;
  perform set_config('genius.forgetting', '', true);
  return jsonb_build_object('applied', n, 'membersRemoved', gone, 'sharesRemoved', shares, 'rolesChanged', roles,
    -- accounts that were deleted after the backup: only named. Deleting a login is done by a person, in the project's own user list
    'accountsToDelete', case when jsonb_typeof(p_journal -> 'accounts') = 'array' then (select coalesce(jsonb_agg(a.id), '[]'::jsonb) from auth.users a where not p_journal -> 'accounts' @> to_jsonb(a.id::text)) else '[]'::jsonb end);
end;
$$;

do $$
declare
  f record;
  person text[] := array['genius_file_open', 'genius_files_list', 'genius_file_delete', 'genius_object_visible', 'genius_designs_export', 'genius_prefs_export', 'genius_design_delete', 'genius_pref_forget'];
  server text[] := array['genius_file_access', 'genius_file_begin', 'genius_file_attach', 'genius_files_sweep', 'genius_purge_done', 'genius_files_check', 'genius_deletion_journal', 'genius_reapply_deletions'];
  nobody text[] := array['genius_queue_purge', 'genius_file_gone', 'genius_files_with_thread', 'genius_files_with_message', 'genius_file_role', 'genius_file_readable', 'genius_file_json', 'genius_purge_derived', 'genius_design_stays_deleted'];
begin
  for f in select p.oid::regprocedure as sig, p.proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname = any (person || server || nobody) loop
    execute format('revoke all on function %s from public, anon, authenticated', f.sig);
    if f.proname = any (person) then execute format('grant execute on function %s to authenticated', f.sig); end if;
    if f.proname = any (server) then execute format('grant execute on function %s to service_role', f.sig); end if;
  end loop;
end $$;
