begin;
create table public.genius_sales_runtime (
  grant_id uuid primary key references public.genius_workflow_grants(id),
  workspace_id text not null,
  watermark_ms bigint not null,
  last_ok_ms bigint,
  rotation integer not null default 0,
  next_at timestamptz not null default now(),
  lease uuid,
  lease_until timestamptz,
  error_code text
);
create index genius_sales_due on public.genius_sales_runtime(next_at);
create table public.genius_sales_deals (
  workspace_id text not null, lineage_id text not null, portal_id text not null, deal_id text not null,
  grant_id uuid not null references public.genius_workflow_grants(id),
  checked_at timestamptz,
  facts jsonb not null, state text not null default 'waiting' check(state in ('waiting','ready','review','excluded','unresolved','finished')),
  owner_id text, assign_owner boolean, updated_at timestamptz not null default now(),
  primary key(workspace_id,lineage_id,portal_id,deal_id)
);
create table public.genius_sales_reports (
  report_key text primary key, workspace_id text not null, grant_id uuid not null references public.genius_workflow_grants(id),
  report jsonb not null, created_at timestamptz not null default now()
);
alter table public.genius_sales_runtime enable row level security;
alter table public.genius_sales_deals enable row level security;
alter table public.genius_sales_reports enable row level security;
revoke all on public.genius_sales_runtime,public.genius_sales_deals,public.genius_sales_reports from public,anon,authenticated;
grant select,insert,update on public.genius_sales_runtime,public.genius_sales_deals,public.genius_sales_reports to service_role;
-- The standing grant and its runnable state become visible together.
create function public.genius_sales_activate(p_ws text,p_lineage text,p_definition jsonb,p_digest text,p_approver uuid,p_portal text,p_limits jsonb,p_expires timestamptz) returns jsonb
language plpgsql security definer set search_path to 'public','pg_temp' as $$
declare r jsonb;
begin
 r:=public.genius_activate_workflow_rule(p_ws,p_lineage,p_definition,p_digest,p_approver,p_portal,p_limits,p_expires);
 insert into public.genius_sales_runtime(grant_id,workspace_id,watermark_ms) values((r->>'id')::uuid,p_ws,greatest((p_definition->'rule'->>'activatedAtMs')::bigint,floor(extract(epoch from now())*1000)::bigint));
 return r;
end $$;
create function public.genius_sales_claim(p_workspaces text[],p_limit integer) returns jsonb
language sql security definer set search_path to 'public','pg_temp' as $$
 with due as (
 select s.grant_id from public.genius_sales_runtime s join public.genius_workflow_grants g on g.id=s.grant_id and g.workspace_id=s.workspace_id
 where s.workspace_id=any(p_workspaces) and g.status='active' and g.expires_at>now() and s.next_at<=now()
 and (s.lease_until is null or s.lease_until<=now())
 order by s.next_at,s.grant_id limit greatest(least(p_limit,5),1) for update of s skip locked
 ), claimed as (
 update public.genius_sales_runtime s set lease=gen_random_uuid(),lease_until=now()+interval '5 minutes'
 from due where s.grant_id=due.grant_id returning s.*
 )
 select coalesce(jsonb_agg(to_jsonb(c)), '[]'::jsonb) from claimed c
$$;
-- Persist all pages as a batch, preserving already-decided deals and the prior cursor on failure.
create function public.genius_sales_store_poll(p_grant uuid,p_lease uuid,p_rows jsonb,p_watermark bigint,p_now bigint) returns boolean
language plpgsql security definer set search_path to 'public','pg_temp' as $$
declare s public.genius_sales_runtime; g public.genius_workflow_grants; r public.genius_workflow_revisions; item jsonb;
begin
 select * into s from public.genius_sales_runtime where grant_id=p_grant and lease=p_lease and lease_until>now() for update;
 if not found then return false; end if;
 select * into g from public.genius_workflow_grants where id=p_grant and workspace_id=s.workspace_id and status='active' and expires_at>now() for update;
 if not found then return false; end if;
 select * into r from public.genius_workflow_revisions where id=g.revision_id and workspace_id=s.workspace_id;
 if not found or p_watermark<s.watermark_ms or jsonb_typeof(p_rows) is distinct from 'array' or jsonb_array_length(p_rows)>5000 then return false; end if;
 for item in select value from jsonb_array_elements(p_rows) loop
   insert into public.genius_sales_deals(workspace_id,lineage_id,portal_id,deal_id,grant_id,facts)
   values(s.workspace_id,r.lineage_id,g.portal_id,item->>'id',g.id,item)
   on conflict(workspace_id,lineage_id,portal_id,deal_id) do update set facts=excluded.facts,updated_at=now()
   where genius_sales_deals.state='waiting' and genius_sales_deals.grant_id=g.id;
 end loop;
 update public.genius_sales_runtime set watermark_ms=p_watermark,last_ok_ms=p_now where grant_id=p_grant and lease=p_lease;
 return true;
end $$;
-- Allocate rotation and freeze the decision exactly once, within the current fenced lease.
create function public.genius_sales_decide(p_grant uuid,p_lease uuid,p_deal text,p_state text,p_owner text,p_assign boolean) returns boolean
language plpgsql security definer set search_path to 'public','pg_temp' as $$
declare s public.genius_sales_runtime; g public.genius_workflow_grants; l text; n integer;
begin
 select * into s from public.genius_sales_runtime where grant_id=p_grant and lease=p_lease and lease_until>now() for update;
 if not found then return false; end if;
 select * into g from public.genius_workflow_grants where id=p_grant and workspace_id=s.workspace_id and status='active' and expires_at>now() for update;
 if not found then return false; end if;
 select lineage_id into l from public.genius_workflow_revisions where id=g.revision_id and workspace_id=s.workspace_id;
 update public.genius_sales_deals set state=p_state,owner_id=p_owner,assign_owner=p_assign,updated_at=now(),checked_at=now()
 where workspace_id=s.workspace_id and lineage_id=l and portal_id=g.portal_id and deal_id=p_deal and grant_id=g.id and state='waiting' and p_state in ('waiting','ready','excluded','review','unresolved');
 get diagnostics n=row_count;
 if n=1 and p_state='ready' and p_assign then update public.genius_sales_runtime set rotation=rotation+1 where grant_id=p_grant; end if;
 return n=1;
end $$;
create function public.genius_sales_release(p_grant uuid,p_lease uuid,p_error text,p_delay integer) returns boolean
language sql security definer set search_path to 'public','pg_temp' as $$
 update public.genius_sales_runtime set lease=null,lease_until=null,error_code=p_error,next_at=now()+make_interval(secs=>greatest(60,least(p_delay,3600)))
 where grant_id=p_grant and lease=p_lease returning true
$$;
revoke all on function public.genius_sales_activate(text,text,jsonb,text,uuid,text,jsonb,timestamptz),public.genius_sales_claim(text[],integer),public.genius_sales_store_poll(uuid,uuid,jsonb,bigint,bigint),public.genius_sales_decide(uuid,uuid,text,text,text,boolean),public.genius_sales_release(uuid,uuid,text,integer) from public,anon,authenticated;
grant execute on function public.genius_sales_activate(text,text,jsonb,text,uuid,text,jsonb,timestamptz),public.genius_sales_claim(text[],integer),public.genius_sales_store_poll(uuid,uuid,jsonb,bigint,bigint),public.genius_sales_decide(uuid,uuid,text,text,text,boolean),public.genius_sales_release(uuid,uuid,text,integer) to service_role;

-- Fence every external reservation against the worker lease and grant. A stale worker cannot begin another dispatch.
create function public.genius_sales_reserve(p_grant uuid,p_lease uuid,p_key text,p_ws text,p_portal text,p_digest text,p_tool text,p_run text) returns text
language plpgsql security definer set search_path to 'public','pg_temp' as $$
begin
 perform 1 from public.genius_sales_runtime where grant_id=p_grant and workspace_id=p_ws and lease=p_lease and lease_until>now() for update;
 if not found then return 'not_active'; end if;
 return public.genius_reserve_workflow_checked(p_key,p_ws,p_grant,p_portal,p_digest,p_tool,p_run);
end $$;
revoke all on function public.genius_sales_reserve(uuid,uuid,text,text,text,text,text,text) from public,anon,authenticated;
grant execute on function public.genius_sales_reserve(uuid,uuid,text,text,text,text,text,text) to service_role;

create function public.genius_sales_finish_deal(p_grant uuid,p_lease uuid,p_deal text,p_state text) returns boolean
language plpgsql security definer set search_path to 'public','pg_temp' as $$
declare s public.genius_sales_runtime; g public.genius_workflow_grants; l text; n integer;
begin
 select * into s from public.genius_sales_runtime where grant_id=p_grant and lease=p_lease and lease_until>now() for update;
 if not found then return false; end if;
 select * into g from public.genius_workflow_grants where id=p_grant and workspace_id=s.workspace_id and status='active' and expires_at>now() for update;
 if not found then return false; end if;
 select lineage_id into l from public.genius_workflow_revisions where id=g.revision_id and workspace_id=s.workspace_id;
 update public.genius_sales_deals set state=p_state,updated_at=now() where workspace_id=s.workspace_id and lineage_id=l and portal_id=g.portal_id and deal_id=p_deal and grant_id=g.id and state='ready' and p_state in ('finished','review');
 get diagnostics n=row_count; return n=1;
end $$;
revoke all on function public.genius_sales_finish_deal(uuid,uuid,text,text) from public,anon,authenticated;
grant execute on function public.genius_sales_finish_deal(uuid,uuid,text,text) to service_role;
commit;
