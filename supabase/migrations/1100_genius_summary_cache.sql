-- Private, exact-snapshot summaries. No raw facts, prompts, embeddings or conversational memory are saved here.
-- Readers are never clients: an authenticated application server binds the verified user to these service-only RPCs.
begin;
create table if not exists public.genius_summary_cache (
  workspace_id text not null references public.workspaces(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  kind text not null check(kind in ('dashboard','record')),
  resource_id text not null check(resource_id ~ '^[A-Za-z0-9_.:-]{1,160}$'),
  digest text not null check(digest ~ '^[a-f0-9]{64}$'),
  access_stamp text not null,
  answer text check(answer is null or length(answer) between 1 and 2000),
  lease uuid,
  lease_until timestamptz,
  updated_at timestamptz not null default now(),
  primary key(workspace_id,user_id,kind,resource_id)
);
alter table public.genius_summary_cache enable row level security;
revoke all on public.genius_summary_cache from public,anon,authenticated;
create index if not exists genius_summary_cache_age_idx on public.genius_summary_cache(workspace_id,user_id,updated_at desc);

-- Include role/field-grant and schema changes in the version. The data digest itself is recalculated
-- from the currently submitted permission-filtered facts. Record-specific access is checked independently.
create or replace function public.genius_summary_access_stamp(p_workspace text,p_user uuid,p_kind text,p_resource text)
returns text language plpgsql stable security definer set search_path=public,pg_temp as $$
declare m public.workspace_members; root public.crm_modules; rec public.crm_records; k text; s text; stamp text;
begin
 if not public.crm_has_permission(p_workspace,'workspace.read',p_user) or not public.crm_has_permission(p_workspace,'records.read',p_user) or not public.crm_has_permission(p_workspace,'schema.read',p_user) then return null; end if;
 select * into m from public.workspace_members where workspace_id=p_workspace and user_id=p_user and status='active';
 if not found then return null; end if;
 if p_kind='record' then
  select * into rec from public.crm_records where workspace_id=p_workspace and id=p_resource and deleted_at is null and not archived;
  if not found then return null; end if;
  select * into root from public.crm_modules where workspace_id=p_workspace and id=rec.module_id and deleted_at is null;
  if not found then return null; end if;
  foreach k in array array[m.role,'role_'||m.role] loop
   if root.def #> array['permissions',k,'view']='false'::jsonb then return null; end if;
   s:=root.def #>> array['recordScope',k];
   if s='none' or (s='own' and rec.created_by is distinct from p_user) then return null; end if;
  end loop;
 elsif p_kind<>'dashboard' then return null;
 end if;
 -- Schema versions invalidate any previously allowed source/field after changes, including deleted modules.
 select md5(concat_ws('|',m.role,m.updated_at::text,m.permissions::text,m.field_access::text,
   (select coalesce(string_agg(role||':'||permission||':'||allowed::text,',' order by role,permission),'') from public.workspace_role_overrides where workspace_id=p_workspace),
   (select coalesce(string_agg(id||':'||version::text||':'||coalesce(deleted_at::text,''),',' order by id),'') from public.crm_modules where workspace_id=p_workspace),
   (select coalesce(string_agg(module_id||':'||id||':'||updated_at::text||':'||coalesce(deleted_at::text,''),',' order by module_id,id),'') from public.crm_fields where workspace_id=p_workspace),
   case when p_kind='record' then rec.version::text else '' end)) into stamp;
 return stamp;
end $$;
revoke all on function public.genius_summary_access_stamp(text,uuid,text,text) from public,anon,authenticated;
grant execute on function public.genius_summary_access_stamp(text,uuid,text,text) to service_role;

create or replace function public.genius_summary_claim(p_workspace text,p_user uuid,p_kind text,p_resource text,p_digest text)
returns jsonb language plpgsql security definer set search_path=public,pg_temp as $$
declare r public.genius_summary_cache; stamp text; claim_id uuid;
begin
 if p_kind not in ('dashboard','record') or p_resource !~ '^[A-Za-z0-9_.:-]{1,160}$' or p_digest !~ '^[a-f0-9]{64}$' then return jsonb_build_object('state','invalid'); end if;
 -- An unsynced local record has no server cache yet; the existing isolated generation path may be used.
 if p_kind='record' and public.crm_has_permission(p_workspace,'records.read',p_user) and public.crm_has_permission(p_workspace,'schema.read',p_user)
   and not exists(select 1 from public.crm_records where workspace_id=p_workspace and id=p_resource) then return jsonb_build_object('state','uncached'); end if;
 stamp:=public.genius_summary_access_stamp(p_workspace,p_user,p_kind,p_resource);
 if stamp is null then return jsonb_build_object('state','denied'); end if;
 -- Serialize actor claims, not model work; this bounds active leases under concurrent devices/workers.
 perform pg_advisory_xact_lock(hashtextextended(p_workspace||':'||p_user::text,0));
 -- Bound size and retention per actor/workspace. Never evict an active lease.
 delete from public.genius_summary_cache where workspace_id=p_workspace and user_id=p_user and updated_at<now()-interval '30 days' and (lease_until is null or lease_until<=now());
 delete from public.genius_summary_cache where (workspace_id,user_id,kind,resource_id) in (
   select workspace_id,user_id,kind,resource_id from public.genius_summary_cache
   where workspace_id=p_workspace and user_id=p_user and (lease_until is null or lease_until<=now())
   order by updated_at desc offset 199);
 insert into public.genius_summary_cache(workspace_id,user_id,kind,resource_id,digest,access_stamp) values(p_workspace,p_user,p_kind,p_resource,p_digest,stamp) on conflict do nothing;
 select * into r from public.genius_summary_cache where workspace_id=p_workspace and user_id=p_user and kind=p_kind and resource_id=p_resource for update;
 if r.digest=p_digest and r.access_stamp=stamp then
  if r.answer is not null then return jsonb_build_object('state','hit','answer',r.answer,'at',r.updated_at); end if;
  if r.lease_until>now() then return jsonb_build_object('state','busy'); end if;
 end if;
 if (select count(*) from public.genius_summary_cache where workspace_id=p_workspace and user_id=p_user and lease_until>now() and (kind,resource_id)<>(p_kind,p_resource))>=4 then return jsonb_build_object('state','busy'); end if;
 claim_id:=gen_random_uuid();
 update public.genius_summary_cache set digest=p_digest,access_stamp=stamp,answer=null,lease=claim_id,lease_until=now()+interval '5 minutes',updated_at=now() where workspace_id=p_workspace and user_id=p_user and kind=p_kind and resource_id=p_resource;
 return jsonb_build_object('state','claimed','lease',claim_id);
end $$;
revoke all on function public.genius_summary_claim(text,uuid,text,text,text) from public,anon,authenticated;
grant execute on function public.genius_summary_claim(text,uuid,text,text,text) to service_role;

create or replace function public.genius_summary_settle(p_workspace text,p_user uuid,p_kind text,p_resource text,p_digest text,p_lease uuid,p_answer text)
returns boolean language plpgsql security definer set search_path=public,pg_temp as $$
declare stamp text; changed integer;
begin
 stamp:=public.genius_summary_access_stamp(p_workspace,p_user,p_kind,p_resource);
 if p_answer is not null and length(p_answer) not between 1 and 2000 then return false; end if;
 update public.genius_summary_cache set answer=case when access_stamp=stamp then p_answer else null end,lease=null,lease_until=null,updated_at=now()
 where workspace_id=p_workspace and user_id=p_user and kind=p_kind and resource_id=p_resource and digest=p_digest and lease=p_lease;
 get diagnostics changed=row_count;
 return changed=1 and stamp is not null;
end $$;
revoke all on function public.genius_summary_settle(text,uuid,text,text,text,uuid,text) from public,anon,authenticated;
grant execute on function public.genius_summary_settle(text,uuid,text,text,text,uuid,text) to service_role;
commit;
