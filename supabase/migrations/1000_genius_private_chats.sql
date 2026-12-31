-- Zedue 1000: a person's saved Genius chat is private to that person.
--
-- The chat of a workspace is kept as a crm_objects row (kind 'studio', id 'chat_<user id without dashes>'). Until now it followed the
-- rules of shared design objects, which was wrong in both directions:
--   * every member with schema.read (all roles, viewers included) could read another member's whole chat through crm_get_object and crm_snapshot;
--   * a member without schema.manage could never save their own chat.
-- Now only its owner can read, write or delete it, any active member may save their own, and saving it no longer writes to the shared
-- change feed, the audit trail or the workflow outbox.
--
-- Additive and idempotent. No row is changed or deleted. Requires 0500 and 0550.
-- Rollback: supabase/rollback/1000_genius_private_chats.down.sql (it brings the exposure back; use it only together with the older app build).

create or replace function public.crm_is_private_chat(p_kind text, p_id text)
returns boolean language sql immutable as $$
  select coalesce(p_kind = 'studio' and p_id like 'chat\_%', false);
$$;

-- the id alone is not proof: a row someone else created under this person's id is not theirs
create or replace function public.crm_private_chat_id(p_user uuid)
returns text language sql immutable as $$
  select 'chat_' || replace(p_user::text, '-', '');
$$;

create or replace function public.crm_object_visible(p_kind text, p_id text, p_created_by uuid, p_user uuid)
returns boolean language sql immutable as $$
  select not public.crm_is_private_chat(p_kind, p_id)
      or coalesce(p_user is not null and p_id = public.crm_private_chat_id(p_user) and p_created_by = p_user, false);
$$;

-- a second lock under every write path (including the browser-storage migration): nobody writes a chat under another person's id
create or replace function public.crm_private_chat_guard()
returns trigger language plpgsql set search_path = public, pg_temp as $$
declare
  uid uuid := auth.uid();
begin
  if public.crm_is_private_chat(new.kind, new.id) and uid is not null and (new.id <> public.crm_private_chat_id(uid) or new.created_by is distinct from uid) then
    raise exception using errcode = 'ZD403', message = 'forbidden', hint = 'A chat can only be saved by the person it belongs to.';
  end if;
  return new;
end;
$$;
drop trigger if exists crm_objects_private_chat_guard on public.crm_objects;
create trigger crm_objects_private_chat_guard before insert or update on public.crm_objects for each row execute function public.crm_private_chat_guard();

drop policy if exists crm_objects_select on public.crm_objects;
create policy crm_objects_select on public.crm_objects for select to authenticated
  using (public.crm_has_permission(workspace_id, 'schema.read') and public.crm_object_visible(kind, id, created_by, auth.uid()));

-- the feed carries ids only, but the id of a chat names a person and its versions say when they were talking to Genius
drop policy if exists crm_change_feed_select on public.crm_change_feed;
create policy crm_change_feed_select on public.crm_change_feed for select to authenticated
  using (public.crm_is_member(workspace_id) and not public.crm_is_private_chat(entity_kind, entity_id));

create or replace function public.crm_object_upsert(p_workspace text, p_kind text, p_id text, p_doc jsonb, p_expected_version bigint default null, p_module text default null, p_parent text default null, p_name text default null, p_position integer default null)
returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare
  chat boolean := public.crm_is_private_chat(p_kind, p_id);
  perm text := case when chat then 'workspace.read' else public.crm_object_permission(p_kind, true) end;
  uid uuid;
  old public.crm_objects;
  o public.crm_objects;
begin
  if perm is null then
    perform public.crm_raise('ZD422', 'validation_failed', jsonb_build_object('kind', 'Unknown object kind'));
  end if;
  uid := public.crm_require_permission(p_workspace, perm);
  if chat and p_id <> public.crm_private_chat_id(uid) then
    perform public.crm_raise('ZD404', 'not_found', jsonb_build_object('entity', p_kind));
  end if;
  if p_id is null or p_id !~ '^[A-Za-z0-9_.:-]{1,160}$' then
    perform public.crm_raise('ZD422', 'validation_failed', jsonb_build_object('id', 'Invalid id'));
  end if;
  if p_doc is null or jsonb_typeof(p_doc) <> 'object' then
    perform public.crm_raise('ZD422', 'validation_failed', jsonb_build_object('doc', 'The document must be an object'));
  end if;
  if p_module is not null and not exists (select 1 from public.crm_modules where workspace_id = p_workspace and id = p_module) then
    perform public.crm_raise('ZD422', 'validation_failed', jsonb_build_object('moduleId', 'Unknown module'));
  end if;
  select * into old from public.crm_objects where workspace_id = p_workspace and kind = p_kind and id = p_id for update;
  if found and chat and old.created_by is distinct from uid then
    -- something another person put under this person's chat id: it was never theirs, so it is replaced and never shown to them
    update public.crm_objects set doc = p_doc, module_id = null, parent_id = null, name = left(coalesce(p_name, ''), 300),
      version = version + 1, created_by = uid, updated_by = uid, updated_at = now(), deleted_at = null
    where workspace_id = p_workspace and kind = p_kind and id = p_id returning * into o;
  elsif old.id is not null then
    if old.doc = p_doc and old.deleted_at is null and old.module_id is not distinct from p_module and old.parent_id is not distinct from p_parent then
      return public.crm_object_json(old);
    end if;
    if p_expected_version is null or old.version <> p_expected_version then
      perform public.crm_raise('ZD409', 'version_conflict', jsonb_build_object('entity', p_kind, 'id', p_id, 'currentVersion', old.version, 'expectedVersion', p_expected_version));
    end if;
    update public.crm_objects set doc = p_doc, module_id = p_module, parent_id = p_parent, name = left(coalesce(p_name, name), 300), position = coalesce(p_position, position),
      version = version + 1, updated_by = uid, updated_at = now(), deleted_at = null
    where workspace_id = p_workspace and kind = p_kind and id = p_id returning * into o;
  else
    if p_expected_version is not null then
      perform public.crm_raise('ZD404', 'not_found', jsonb_build_object('entity', p_kind, 'id', p_id));
    end if;
    insert into public.crm_objects (workspace_id, kind, id, module_id, parent_id, name, position, doc, created_by, updated_by)
    values (p_workspace, p_kind, p_id, p_module, p_parent, left(coalesce(p_name, ''), 300), coalesce(p_position, 0), p_doc, uid, uid) returning * into o;
  end if;
  -- a private chat is nobody else's business: no event for workflows, no audit row, no feed row
  if not chat then
    if p_kind not in ('activity', 'workflow_run') then
      perform public.crm_emit(p_workspace, 'object.changed', p_module, p_kind || ':' || p_id, o.version, uid, null, jsonb_build_object('kind', p_kind, 'id', p_id), '{}', null);
      perform public.crm_audit(uid, p_workspace, p_kind || '.saved', p_kind, p_id, p_module, 'info', left(initcap(replace(p_kind, '_', ' ')) || ' saved', 2000));
    end if;
    perform public.crm_feed(p_workspace, 'object', p_kind, p_id, p_module, o.version, case when old.id is null then 'create' else 'update' end, uid);
  end if;
  return public.crm_object_json(o);
end;
$$;

create or replace function public.crm_object_delete(p_workspace text, p_kind text, p_id text, p_expected_version bigint)
returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare
  chat boolean := public.crm_is_private_chat(p_kind, p_id);
  perm text := case when chat then 'workspace.read' else public.crm_object_permission(p_kind, true) end;
  uid uuid;
  old public.crm_objects;
  o public.crm_objects;
begin
  if perm is null then
    perform public.crm_raise('ZD422', 'validation_failed', jsonb_build_object('kind', 'Unknown object kind'));
  end if;
  uid := public.crm_require_permission(p_workspace, perm);
  select * into old from public.crm_objects where workspace_id = p_workspace and kind = p_kind and id = p_id for update;
  if not found or not public.crm_object_visible(old.kind, old.id, old.created_by, uid) then
    perform public.crm_raise('ZD404', 'not_found', jsonb_build_object('entity', p_kind, 'id', p_id));
  end if;
  if old.deleted_at is not null then
    return public.crm_object_json(old);
  end if;
  if p_expected_version is null or old.version <> p_expected_version then
    perform public.crm_raise('ZD409', 'version_conflict', jsonb_build_object('entity', p_kind, 'id', p_id, 'currentVersion', old.version, 'expectedVersion', p_expected_version));
  end if;
  update public.crm_objects set deleted_at = now(), version = version + 1, updated_by = uid, updated_at = now() where workspace_id = p_workspace and kind = p_kind and id = p_id returning * into o;
  -- a dashboard takes its widgets with it
  if p_kind = 'dashboard' then
    update public.crm_objects set deleted_at = now(), version = version + 1, updated_by = uid, updated_at = now() where workspace_id = p_workspace and kind = 'widget' and parent_id = p_id and deleted_at is null;
  end if;
  if not chat then
    perform public.crm_emit(p_workspace, 'object.changed', o.module_id, p_kind || ':' || p_id, o.version, uid, jsonb_build_object('kind', p_kind, 'id', p_id), null, '{}', null);
    perform public.crm_feed(p_workspace, 'object', p_kind, p_id, o.module_id, o.version, 'delete', uid);
    perform public.crm_audit(uid, p_workspace, p_kind || '.deleted', p_kind, p_id, o.module_id, 'notice', left(initcap(replace(p_kind, '_', ' ')) || ' deleted', 2000));
  end if;
  return public.crm_object_json(o);
end;
$$;

create or replace function public.crm_get_object(p_workspace text, p_kind text, p_id text)
returns jsonb language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  uid uuid;
  o public.crm_objects;
begin
  uid := public.crm_require_permission(p_workspace, case when public.crm_is_private_chat(p_kind, p_id) then 'workspace.read' else coalesce(public.crm_object_permission(p_kind, false), 'schema.read') end);
  select * into o from public.crm_objects where workspace_id = p_workspace and kind = p_kind and id = p_id;
  -- the same answer for "not there" and "not yours"
  return case when found and public.crm_object_visible(o.kind, o.id, o.created_by, uid) then public.crm_object_json(o) end;
end;
$$;

-- the snapshot renders the workspace: chats are loaded on their own, by their owner
create or replace function public.crm_snapshot(p_workspace text, p_after text default null, p_limit integer default 2000)
returns jsonb language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  uid uuid := public.crm_require_permission(p_workspace, 'schema.read');
  lim integer := least(greatest(coalesce(p_limit, 2000), 1), 5000);
  can_read boolean := public.crm_has_permission(p_workspace, 'records.read', uid);
  recs jsonb;
  last_id text;
  w public.workspaces;
begin
  select * into w from public.workspaces where id = p_workspace;
  select coalesce(jsonb_agg(public.crm_record_json(r, public.crm_field_access(p_workspace, r.module_id, uid)) order by r.id), '[]'::jsonb), max(r.id)
  into recs, last_id
  from (select x.* from public.crm_records x join public.crm_modules mm on mm.workspace_id = x.workspace_id and mm.id = x.module_id and mm.deleted_at is null
        where can_read and x.workspace_id = p_workspace and (p_after is null or x.id > p_after) order by x.id limit lim) r;
  return jsonb_build_object(
    'workspace', public.crm_workspace_json(w, uid),
    'modules', case when p_after is null then coalesce((select jsonb_agg(public.crm_module_json(m) order by m.position, m.id) from public.crm_modules m where m.workspace_id = p_workspace and m.deleted_at is null), '[]'::jsonb) end,
    'objects', case when p_after is null then coalesce((select jsonb_agg(public.crm_object_json(o) order by o.kind, o.position, o.id) from public.crm_objects o where o.workspace_id = p_workspace and o.deleted_at is null
      and not public.crm_is_private_chat(o.kind, o.id)
      and (o.kind not in ('activity', 'workflow_run') or o.created_at > now() - interval '90 days')), '[]'::jsonb) end,
    'records', recs,
    'nextCursor', case when jsonb_array_length(recs) = lim then last_id end,
    'feedCursor', coalesce((select max(id) from public.crm_change_feed where workspace_id = p_workspace), 0),
    'at', now());
end;
$$;

-- rows written before this migration stay in the feed until it is purged, and are no longer handed out
create or replace function public.crm_changes_since(p_workspace text, p_cursor bigint, p_limit integer default 500)
returns jsonb language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  perform public.crm_require_permission(p_workspace, 'workspace.read');
  return coalesce((select jsonb_agg(jsonb_build_object('id', c.id, 'entity', c.entity, 'kind', c.entity_kind, 'entityId', c.entity_id, 'moduleId', c.module_id, 'version', c.version, 'op', c.op, 'actorId', c.actor_id, 'at', c.created_at) order by c.id)
    from (select * from public.crm_change_feed where workspace_id = p_workspace and id > coalesce(p_cursor, 0) and not public.crm_is_private_chat(entity_kind, entity_id)
          order by id limit least(greatest(p_limit, 1), 2000)) c), '[]'::jsonb);
end;
$$;

do $$
declare
  f text;
begin
  foreach f in array array['crm_is_private_chat(text, text)', 'crm_private_chat_id(uuid)', 'crm_object_visible(text, text, uuid, uuid)'] loop
    execute format('revoke all on function public.%s from public, anon', f);
    execute format('grant execute on function public.%s to authenticated, service_role', f);
  end loop;
  revoke all on function public.crm_private_chat_guard() from public, anon, authenticated;
end;
$$;
