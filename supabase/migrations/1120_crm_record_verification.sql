begin;
create table public.crm_verification_preferences (
 workspace_id text not null references public.workspaces(id) on delete cascade,
 actor_id uuid not null, kind text not null check(kind in ('email','website','company')),
 provider text not null check(provider in ('zedue','hunter','apollo','zerobounce','linkedin')),
 automatic boolean not null default false, account_id text not null default '', updated_at timestamptz not null default now(),
 primary key(workspace_id,actor_id,kind),
 check(provider='zedue' or (kind='email' and provider in ('hunter','apollo','zerobounce')) or (kind='company' and provider='linkedin'))
);
create table public.crm_verification_jobs (
 id bigint generated always as identity primary key,
 workspace_id text not null, module_id text not null, record_id text not null, field_id text not null,
 actor_id uuid not null, kind text not null check(kind in ('email','website','company')),
 provider text not null check(provider in ('zedue','hunter','apollo','zerobounce','linkedin')),
 account_id text not null default '', is_automatic boolean not null default false,
 value text not null check(length(value) between 1 and 2000), company_url text not null default '',
 record_version bigint not null, state text not null default 'pending' check(state in ('pending','claimed','finished','cancelled')),
 result jsonb, checked_at timestamptz, created_at timestamptz not null default now(), lease_until timestamptz,
 claim_token uuid, attempts integer not null default 0, dispatch_at timestamptz,
 foreign key(workspace_id,record_id) references public.crm_records(workspace_id,id) on delete cascade,
 foreign key(workspace_id,module_id,field_id) references public.crm_fields(workspace_id,module_id,id) on delete cascade,
 unique(workspace_id,record_id,field_id,actor_id,provider,account_id,value,company_url)
);
create index crm_verification_pending_idx on public.crm_verification_jobs(state,created_at) where state in ('pending','claimed');
create index crm_verification_field_idx on public.crm_verification_jobs(workspace_id,record_id,field_id,actor_id);
create table public.crm_verification_quota (
 actor_id uuid not null, day date not null, count integer not null default 0 check(count between 0 and 25),
 primary key(actor_id,day)
);
alter table public.crm_verification_preferences enable row level security;
alter table public.crm_verification_jobs enable row level security;
alter table public.crm_verification_quota enable row level security;
revoke all on public.crm_verification_preferences,public.crm_verification_jobs,public.crm_verification_quota from public,anon,authenticated;
grant all on public.crm_verification_preferences,public.crm_verification_jobs,public.crm_verification_quota to service_role;
revoke all on sequence public.crm_verification_jobs_id_seq from public,anon,authenticated;
grant usage,select on sequence public.crm_verification_jobs_id_seq to service_role;
-- Match the existing provider-record ACL using an explicit trusted server actor.
create function public.crm_verification_visible(p_workspace text,p_module text,p_record text,p_field text,p_actor uuid)
returns boolean language plpgsql stable security definer set search_path=public,pg_temp as $$
declare rk text; m public.crm_modules; r public.crm_records; f public.crm_fields; k text; s text;
begin
 rk:=public.crm_member_role(p_workspace,p_actor);
 if rk is null or not public.crm_has_permission(p_workspace,'records.read',p_actor) or not public.crm_has_permission(p_workspace,'schema.read',p_actor) then return false; end if;
 select * into m from public.crm_modules where workspace_id=p_workspace and id=p_module and deleted_at is null;
 if not found then return false; end if;
 select * into r from public.crm_records where workspace_id=p_workspace and module_id=p_module and id=p_record and deleted_at is null and not archived;
 if not found then return false; end if;
 select * into f from public.crm_fields where workspace_id=p_workspace and module_id=p_module and id=p_field and deleted_at is null;
 if not found then return false; end if;
 if f.config->'sensitive'='true'::jsonb or f.type='password' or public.crm_field_access(p_workspace,p_module,p_actor)->>p_field='hidden' then return false; end if;
 foreach k in array array[rk,'role_'||rk] loop
  if m.def#>array['permissions',k,'view']='false'::jsonb or f.config#>>array['permissions',k]='hidden' then return false; end if;
  s:=m.def#>>array['recordScope',k];
  if s='none' or (s='own' and r.created_by is distinct from p_actor) then return false; end if;
 end loop;
 return true;
end $$;
create function public.crm_verification_kind(f public.crm_fields) returns text language sql stable as $$
 select case
 when f.type='email' then 'email'
 when f.type in ('shortText','longText') and (
 regexp_replace(lower(f.label),'[^a-z0-9]','','g') in ('company','companyname','organization','organizationname','organisation','organisationname','businessname') or
 regexp_replace(lower(f.name),'[^a-z0-9]','','g') in ('company','companyname','organization','organizationname','organisation','organisationname','businessname') or (regexp_replace(lower(f.label),'[^a-z0-9]','','g')='name' and exists(select 1 from public.crm_modules m where m.workspace_id=f.workspace_id and m.id=f.module_id and regexp_replace(lower(m.name),'[^a-z0-9]','','g') in ('company','companies','organizations','organisations','businesses','accounts')))) then 'company'
 when f.type='website' then 'website'
 else null end;
$$;
-- Only return current, eligible, authorized data; LinkedIn URL is optional and independently authorized.
create function public.crm_verification_input(p_workspace text,p_record text,p_field text,p_actor uuid)
returns jsonb language plpgsql stable security definer set search_path=public,pg_temp as $$
declare r public.crm_records; f public.crm_fields; k text; v text; u text:='';
begin
 select * into r from public.crm_records where workspace_id=p_workspace and id=p_record and deleted_at is null and not archived;
 if not found or not public.crm_verification_visible(p_workspace,r.module_id,p_record,p_field,p_actor) then return null; end if;
 select * into f from public.crm_fields where workspace_id=p_workspace and module_id=r.module_id and id=p_field and deleted_at is null;
 k:=public.crm_verification_kind(f);
 v:=btrim(r.data->>p_field);
 if k is null or jsonb_typeof(r.data->p_field) is distinct from 'string' or v is null or length(v) not between 1 and 2000 then return null; end if;
 if k='company' then
 -- Exact organization ID (including URN or numeric company URL) only. Multiple different IDs are ambiguous.
 select case when count(distinct match_id)=1 then min(match_id) end into u
 from (select case
 when btrim(r.data->>x.id) ~* '^https://(www\.)?linkedin\.com/company/[1-9][0-9]{0,14}/?$' and x.type in ('website','shortText')
 then substring(btrim(r.data->>x.id) from '/company/([1-9][0-9]{0,14})')
 when x.type in ('shortText','number') and (regexp_replace(lower(x.label),'[^a-z0-9]','','g') in ('linkedincompanyid','linkedinorganizationid','linkedinorganisationid') or regexp_replace(lower(x.name),'[^a-z0-9]','','g') in ('linkedincompanyid','linkedinorganizationid','linkedinorganisationid'))
 and btrim(r.data->>x.id) ~ '^(urn:li:organization:)?[1-9][0-9]{0,14}$'
 then substring(btrim(r.data->>x.id) from '([1-9][0-9]{0,14})$')
 else null end match_id
 from public.crm_fields x where x.workspace_id=p_workspace and x.module_id=r.module_id and x.deleted_at is null and x.id<>p_field
 and public.crm_verification_visible(p_workspace,r.module_id,p_record,x.id,p_actor)) refs;
 end if;
 return jsonb_build_object('kind',k,'value',v,'companyUrl',coalesce(u,''),'moduleId',r.module_id,'recordVersion',r.version);
end $$;
create function public.crm_verification_enqueue(p_workspace text,p_record text,p_field text,p_actor uuid,p_provider text default null,p_auto boolean default false)
returns bigint language plpgsql security definer set search_path=public,pg_temp as $$
declare i jsonb; pref public.crm_verification_preferences; provider_key text; job_id bigint;
begin
 i:=public.crm_verification_input(p_workspace,p_record,p_field,p_actor);
 if i is null then return null; end if;
 select * into pref from public.crm_verification_preferences where workspace_id=p_workspace and actor_id=p_actor and kind=i->>'kind';
 provider_key:=coalesce(p_provider,case when not p_auto or pref.automatic then pref.provider else 'zedue' end,'zedue');
 if provider_key<>'zedue' and (pref.provider is distinct from provider_key or pref.account_id='' or not public.crm_has_permission(p_workspace,'records.update',p_actor) or (p_auto and not pref.automatic)) then return null; end if;
 if provider_key not in ('zedue','hunter','apollo','zerobounce','linkedin') or
  (provider_key<>'zedue' and not((i->>'kind'='email' and provider_key in ('hunter','apollo','zerobounce')) or (i->>'kind'='company' and provider_key='linkedin'))) then return null; end if;
 insert into public.crm_verification_jobs(workspace_id,module_id,record_id,field_id,actor_id,kind,provider,account_id,is_automatic,value,company_url,record_version)
 values(p_workspace,i->>'moduleId',p_record,p_field,p_actor,i->>'kind',provider_key,case when provider_key='zedue' then '' else pref.account_id end,p_auto,i->>'value',i->>'companyUrl',(i->>'recordVersion')::bigint)
 on conflict(workspace_id,record_id,field_id,actor_id,provider,account_id,value,company_url) do update
 set record_version=excluded.record_version,
 is_automatic=case when not excluded.is_automatic then false else crm_verification_jobs.is_automatic end,
 state=case when crm_verification_jobs.state='cancelled' and (crm_verification_jobs.dispatch_at is null or crm_verification_jobs.provider='zedue') then 'pending'
 when not excluded.is_automatic and crm_verification_jobs.provider='zedue' and crm_verification_jobs.state='finished' and
 (crm_verification_jobs.checked_at<now()-interval '7 days' or (crm_verification_jobs.result->>'status' in ('error','unknown','unreachable') and crm_verification_jobs.checked_at<now()-interval '5 minutes')) then 'pending'
 when not excluded.is_automatic and crm_verification_jobs.provider<>'zedue' and crm_verification_jobs.state='finished' and crm_verification_jobs.dispatch_at is null and crm_verification_jobs.checked_at::date<current_date then 'pending'
 else crm_verification_jobs.state end,
 attempts=case when crm_verification_jobs.provider='zedue' and crm_verification_jobs.state in ('finished','cancelled') and not excluded.is_automatic then 0 else crm_verification_jobs.attempts end
 returning id into job_id;
 return job_id;
end $$;
create function public.crm_verification_trigger() returns trigger language plpgsql security definer set search_path=public,pg_temp as $$
declare f public.crm_fields; actor uuid:=auth.uid(); i jsonb;
begin
 if tg_op='DELETE' then return old; end if;
 if new.deleted_at is not null or new.archived then
 update public.crm_verification_jobs set state='cancelled' where workspace_id=new.workspace_id and record_id=new.id and state in ('pending','claimed');
 return new;
 end if;
 -- Cancel in-flight stale checks for changed values and independently changed company URLs at claim/finish.
 if tg_op='UPDATE' then
 update public.crm_verification_jobs j set state='cancelled'
 where j.workspace_id=new.workspace_id and j.record_id=new.id and j.state in ('pending','claimed')
 and (new.data->>j.field_id is distinct from old.data->>j.field_id or j.kind='company' and (public.crm_verification_input(new.workspace_id,new.id,j.field_id,j.actor_id)->>'companyUrl') is distinct from j.company_url);
 end if;
 if actor is null then return new; end if;
 for f in select * from public.crm_fields where workspace_id=new.workspace_id and module_id=new.module_id and deleted_at is null and public.crm_verification_kind(crm_fields) is not null loop
 if tg_op='INSERT' or old.deleted_at is not null or old.archived or new.data->f.id is distinct from old.data->f.id or (public.crm_verification_kind(f)='company' and exists(select 1 from public.crm_fields x where x.workspace_id=new.workspace_id and x.module_id=new.module_id and x.deleted_at is null and x.type in ('website','shortText','number') and old.data->x.id is distinct from new.data->x.id and (coalesce(old.data->>x.id,'') ilike '%linkedin.com/company/%' or coalesce(new.data->>x.id,'') ilike '%linkedin.com/company/%' or regexp_replace(lower(x.label),'[^a-z0-9]','','g') in ('linkedincompanyid','linkedinorganizationid','linkedinorganisationid') or regexp_replace(lower(x.name),'[^a-z0-9]','','g') in ('linkedincompanyid','linkedinorganizationid','linkedinorganisationid')))) then
 perform public.crm_verification_enqueue(new.workspace_id,new.id,f.id,actor,null,true);
 end if;
 end loop;
 return new;
exception when others then
 raise warning 'CRM verification queue unavailable; ordinary record save preserved';
 return new;
end $$;
create trigger crm_verify_record_write after insert or update of data,deleted_at,archived on public.crm_records for each row execute function public.crm_verification_trigger();
-- Preference changes invalidate queued/claimed work immediately. The claim token
-- cannot finalize after cancellation; a prior paid reservation is never retried.
create function public.crm_verification_preference_cancel() returns trigger language plpgsql security definer set search_path=public,pg_temp as $$
begin
 update public.crm_verification_jobs j set state='cancelled',lease_until=null
 where j.workspace_id=old.workspace_id and j.actor_id=old.actor_id and j.kind=old.kind
 and j.provider<>'zedue' and j.state in ('pending','claimed')
 and (tg_op='DELETE' or j.provider is distinct from new.provider or j.account_id is distinct from new.account_id or (j.is_automatic and not new.automatic));
 if tg_op='DELETE' then return old; end if;
 return new;
end $$;
create trigger crm_verify_preference_cancel after update or delete on public.crm_verification_preferences for each row execute function public.crm_verification_preference_cancel();
-- Atomically reserve bounded external quota at dispatch. Once dispatched a paid check is never retried automatically,
-- even if the process crashes before saving the response. Native checks can recover their lease.
create function public.crm_verification_claim(p_limit int default 8,p_job bigint default null) returns setof public.crm_verification_jobs language plpgsql security definer set search_path=public,pg_temp as $$
declare j public.crm_verification_jobs; i jsonb; n int; pref public.crm_verification_preferences;
begin
 update public.crm_verification_jobs set state='finished',result=jsonb_build_object('status','unknown','detail','Provider result was not confirmed; no automatic duplicate check.'),checked_at=now()
 where state='claimed' and provider<>'zedue' and lease_until<now();
 for j in select * from public.crm_verification_jobs where (p_job is null or id=p_job) and (state='pending' or (state='claimed' and provider='zedue' and lease_until<now())) order by created_at for update skip locked limit greatest(1,least(p_limit,16)) loop
 i:=public.crm_verification_input(j.workspace_id,j.record_id,j.field_id,j.actor_id);
 if i is null or i->>'kind'<>j.kind or i->>'value'<>j.value or coalesce(i->>'companyUrl','')<>j.company_url then
 update public.crm_verification_jobs set state='cancelled' where id=j.id; continue; end if;
 if j.attempts>=3 then update public.crm_verification_jobs set state='finished',result=jsonb_build_object('status','error','detail','Verification could not be completed.'),checked_at=now() where id=j.id; continue; end if;
 if j.provider<>'zedue' then
 select * into pref from public.crm_verification_preferences where workspace_id=j.workspace_id and actor_id=j.actor_id and kind=j.kind;
 if pref.provider is distinct from j.provider or pref.account_id is distinct from j.account_id or (j.is_automatic and not pref.automatic) or not public.crm_has_permission(j.workspace_id,'records.update',j.actor_id) then update public.crm_verification_jobs set state='cancelled' where id=j.id; continue; end if;
 insert into public.crm_verification_quota(actor_id,day,count) values(j.actor_id,current_date,1)
 on conflict(actor_id,day) do update set count=crm_verification_quota.count+1 where crm_verification_quota.count<25 returning count into n;
 if not found then update public.crm_verification_jobs set state='finished',result=jsonb_build_object('status','unknown','detail','Daily provider verification limit reached.'),checked_at=now() where id=j.id; continue; end if;
 end if;
 update public.crm_verification_jobs set state='claimed',claim_token=gen_random_uuid(),lease_until=now()+interval '3 minutes',dispatch_at=now(),attempts=attempts+1,record_version=(i->>'recordVersion')::bigint where id=j.id returning * into j;
 return next j;
 end loop;
end $$;
create function public.crm_verification_current(p_id bigint,p_token uuid) returns boolean language sql stable security definer set search_path=public,pg_temp as $$
 select coalesce((select j.state='claimed' and j.claim_token=p_token and j.lease_until>now()
 and i->>'kind'=j.kind and i->>'value'=j.value and coalesce(i->>'companyUrl','')=j.company_url
 and (j.provider='zedue' or exists(select 1 from public.crm_verification_preferences p where p.workspace_id=j.workspace_id and p.actor_id=j.actor_id and p.kind=j.kind and p.provider=j.provider and p.account_id=j.account_id and (not j.is_automatic or p.automatic) and public.crm_has_permission(j.workspace_id,'records.update',j.actor_id)))
 from public.crm_verification_jobs j cross join lateral (select public.crm_verification_input(j.workspace_id,j.record_id,j.field_id,j.actor_id) as i) inputs where j.id=p_id),false);
$$;
create function public.crm_verification_finish(p_id bigint,p_token uuid,p_result jsonb) returns boolean language plpgsql security definer set search_path=public,pg_temp as $$
begin
 if p_result->>'status' not in ('verified','domain_valid','invalid','unreachable','unknown','mismatch','error') or pg_column_size(p_result)>32768 then return false; end if;
 if not public.crm_verification_current(p_id,p_token) then return false; end if;
 update public.crm_verification_jobs set state='finished',result=p_result,checked_at=now(),lease_until=null where id=p_id and state='claimed' and claim_token=p_token;
 return found;
end $$;
-- Efficient one-call status lookup, no out-of-scope row or field leakage.
create function public.crm_verification_status(p_workspace text,p_actor uuid,p_items jsonb)
returns jsonb language plpgsql stable security definer set search_path=public,pg_temp as $$
declare x jsonb; i jsonb; j public.crm_verification_jobs; pref text; acct text; out jsonb:='[]'::jsonb;
begin
 if jsonb_typeof(p_items)<>'array' or jsonb_array_length(p_items)>100 then return out; end if;
 for x in select * from jsonb_array_elements(p_items) loop
  i:=public.crm_verification_input(p_workspace,x->>'recordId',x->>'fieldId',p_actor);
  if i is null then continue; end if;
  select provider,account_id into pref,acct from public.crm_verification_preferences where workspace_id=p_workspace and actor_id=p_actor and kind=i->>'kind';
  pref:=coalesce(pref,'zedue');
  select * into j from public.crm_verification_jobs
   where workspace_id=p_workspace and record_id=x->>'recordId' and field_id=x->>'fieldId'
   and kind=i->>'kind' and value=i->>'value' and company_url=i->>'companyUrl'
   and state<>'cancelled' and ((actor_id=p_actor and provider=pref and account_id=coalesce(acct,'')) or provider='zedue')
   order by (actor_id=p_actor and provider=pref and account_id=coalesce(acct,'')) desc,(state='finished') desc,created_at desc limit 1;
  out:=out||jsonb_build_array(jsonb_build_object('recordId',x->>'recordId','fieldId',x->>'fieldId','value',i->>'value','kind',i->>'kind',
     'provider',coalesce(j.provider,pref),'status',case when j.id is null then 'unchecked' when j.state<>'finished' then 'pending' when j.provider='zedue' and j.checked_at<now()-interval '7 days' then 'unchecked' else j.result->>'status' end,
     'detail',case when j.id is null then 'Not checked yet.' when j.state<>'finished' then 'Verification queued.' when j.provider='zedue' and j.checked_at<now()-interval '7 days' then 'Verification expired. Check again.' else j.result->>'detail' end,
     'checkedAt',j.checked_at,'faviconUrl',case when j.state='finished' and not(j.provider='zedue' and j.checked_at<now()-interval '7 days') then j.result->>'faviconUrl' end,'canonicalName',case when j.state='finished' and not(j.provider='zedue' and j.checked_at<now()-interval '7 days') then j.result->>'canonicalName' end));
 end loop;
 return out;
end $$;
-- Service-only RPCs and table; authenticated clients never impersonate an actor.
revoke all on function public.crm_verification_visible(text,text,text,text,uuid),public.crm_verification_kind(public.crm_fields),public.crm_verification_input(text,text,text,uuid),public.crm_verification_enqueue(text,text,text,uuid,text,boolean),public.crm_verification_trigger(),public.crm_verification_preference_cancel(),public.crm_verification_claim(int,bigint),public.crm_verification_current(bigint,uuid),public.crm_verification_finish(bigint,uuid,jsonb),public.crm_verification_status(text,uuid,jsonb) from public,anon,authenticated;
grant execute on function public.crm_verification_visible(text,text,text,text,uuid),public.crm_verification_input(text,text,text,uuid),public.crm_verification_enqueue(text,text,text,uuid,text,boolean),public.crm_verification_claim(int,bigint),public.crm_verification_current(bigint,uuid),public.crm_verification_finish(bigint,uuid,jsonb),public.crm_verification_status(text,uuid,jsonb) to service_role;
commit;
