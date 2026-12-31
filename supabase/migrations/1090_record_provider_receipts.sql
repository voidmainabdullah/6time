-- Receipt scope is attached only by the server following a reviewed record action.
-- No recipient, message content, recording URL or provider credentials are persisted.
begin;
alter table public.genius_mcp_receipts add column if not exists module_id text;
alter table public.genius_mcp_receipts add column if not exists record_id text;
create index if not exists genius_mcp_receipts_record_idx on public.genius_mcp_receipts(workspace_id,module_id,record_id,user_id,created_at desc) where record_id is not null;

-- Additional ACL for receipt metadata, beyond workspace membership. The two role
-- spellings occur in synced definitions. Explicit denies always win.
create or replace function public.crm_provider_record_visible(p_workspace text,p_module text,p_record text,p_write boolean default false)
returns boolean language plpgsql stable security definer set search_path=public,pg_temp as $$
declare uid uuid:=auth.uid(); role_key text; m public.crm_modules; r public.crm_records; k text; s text; 
begin
 role_key:=public.crm_member_role(p_workspace,uid);
 if role_key is null or not public.crm_has_permission(p_workspace,'records.read',uid)
   or (p_write and not public.crm_has_permission(p_workspace,'records.update',uid)) then return false; end if;
 select * into m from public.crm_modules where workspace_id=p_workspace and id=p_module and deleted_at is null;
 if not found then return false; end if;
 select * into r from public.crm_records where workspace_id=p_workspace and module_id=p_module and id=p_record and deleted_at is null;
 if not found then return false; end if;
 foreach k in array array[role_key,'role_'||role_key] loop
  if m.def #> array['permissions',k,'view']='false'::jsonb or
    (p_write and m.def #> array['permissions',k,'edit']='false'::jsonb) then return false; end if;
  s:=m.def #>> array['recordScope',k];
  if s='none' or (s='own' and r.created_by is distinct from uid) then return false; end if;
 end loop;
 return true;
end $$;
revoke all on function public.crm_provider_record_visible(text,text,text,boolean) from public,anon;
grant execute on function public.crm_provider_record_visible(text,text,text,boolean) to authenticated;

-- Verify the exact recipient comes from a currently readable, non-sensitive field.
-- Prefer a single unambiguous number/identifier. A stale approval cannot target a changed record.
create or replace function public.crm_provider_record_binding(p_workspace text,p_module text,p_record text,p_recipient text,p_toolkit text)
returns boolean language plpgsql stable security definer set search_path=public,pg_temp as $$
declare uid uuid:=auth.uid(); role_key text; r public.crm_records; f public.crm_fields; access jsonb; val text; vals text[]:='{}'; aliases text[]; 
begin
 if not public.crm_provider_record_visible(p_workspace,p_module,p_record,true) then return false; end if;
 role_key:=public.crm_member_role(p_workspace,uid);
 select * into r from public.crm_records where workspace_id=p_workspace and module_id=p_module and id=p_record;
 access:=public.crm_field_access(p_workspace,p_module,uid);
 aliases:=case p_toolkit when 'facebook' then array['facebookpsid','facebookrecipientid','messengerpsid']
 when 'instagram' then array['instagrampsid','instagramrecipientid'] when 'telegram' then array['telegramchatid'] else null end;
 if aliases is null and p_toolkit not in ('aircall','dialpad','callrail','ring_central','whatsapp','twilio','clicksend') then return false; end if;
 for f in select * from public.crm_fields where workspace_id=p_workspace and module_id=p_module and deleted_at is null loop
  if f.config -> 'sensitive'='true'::jsonb or access->>f.id='hidden' or f.config#>>array['permissions',role_key]='hidden' or f.config#>>array['permissions','role_'||role_key]='hidden' then continue; end if;
  if jsonb_typeof(r.data->f.id)<>'string' then continue; end if;
  val:=btrim(r.data->>f.id);
  if aliases is null then
   if f.type<>'phone' then continue; end if;
   val:=regexp_replace(val,'[ ().-]','','g');
   if val !~ '^\+[1-9][0-9]{6,14}$' then continue; end if;
  else
   if not (regexp_replace(lower(f.name),'[^a-z0-9]','','g')=any(aliases) or regexp_replace(lower(f.label),'[^a-z0-9]','','g')=any(aliases) or regexp_replace(lower(f.id),'[^a-z0-9]','','g')=any(aliases)) then continue; end if;
   if val !~ '^[1-9][0-9]{0,24}$' then continue; end if;
  end if;
  if not val=any(vals) then vals:=array_append(vals,val); end if;
 end loop;
 return coalesce(cardinality(vals)=1 and vals[1]=p_recipient,false);
end $$;
revoke all on function public.crm_provider_record_binding(text,text,text,text,text) from public,anon;
grant execute on function public.crm_provider_record_binding(text,text,text,text,text) to authenticated;

-- Personal actor receipt history. Raw receipt table remains inaccessible to client,
-- and access is rechecked at read time. Unknown/dispatching are never accepted.
create or replace function public.crm_record_provider_activity(p_workspace text,p_module text,p_record text)
returns jsonb language plpgsql stable security definer set search_path=public,pg_temp as $$
begin
 if not public.crm_provider_record_visible(p_workspace,p_module,p_record,false) then
   raise exception using errcode='ZD404',message='record_not_found'; end if;
 return coalesce((select jsonb_agg(jsonb_build_object('id',x.approval_digest,'toolkit',x.toolkit,'tool',x.tool,'state',x.state,'createdAt',x.created_at,'finishedAt',x.finished_at) order by x.created_at desc)
 from (select * from public.genius_mcp_receipts where workspace_id=p_workspace and module_id=p_module and record_id=p_record and user_id=auth.uid() order by created_at desc limit 50) x),'[]'::jsonb);
end $$;
revoke all on function public.crm_record_provider_activity(text,text,text) from public,anon;
grant execute on function public.crm_record_provider_activity(text,text,text) to authenticated;
commit;
