-- Transactional outbox: advancing a due schedule and recording its delivery are one commit.
begin;
create or replace function public.zedue_schedule_dispatch_due(p_limit integer) returns jsonb
language plpgsql security definer set search_path to 'public','pg_temp' as $$
declare s public.genius_schedules; q jsonb; slot bigint; c integer:=0; n integer:=0; dup integer:=0;
begin
  for s in select g.* from public.genius_schedules g join public.genius_intake_sources src
    on src.id=g.source_id and src.workspace_id=g.workspace_id and src.enabled
    where g.enabled and g.next_run_at<=now() order by g.next_run_at,g.id
    limit greatest(least(coalesce(p_limit,20),50),1) for update of g skip locked
  loop
    slot:=floor(extract(epoch from s.next_run_at))::bigint;
    q:=public.zedue_intake_enqueue(s.source_id,'sched:'||s.id||':'||slot,s.workspace_id,s.payload);
    if q->>'event_id' is null then raise exception 'outbox enqueue did not return an event'; end if;
    update public.genius_schedules set last_slot=slot,next_run_at=now()+make_interval(secs=>s.interval_seconds) where id=s.id;
    c:=c+1;
    if (q->>'queued')::boolean then n:=n+1; else dup:=dup+1; end if;
  end loop;
  return jsonb_build_object('claimed',c,'queued',n,'duplicates',dup);
end $$;
revoke all on function public.zedue_schedule_dispatch_due(integer) from public,anon,authenticated;
grant execute on function public.zedue_schedule_dispatch_due(integer) to service_role;
-- Repair the original reservation's row_count type without relying on implicit casts.
create or replace function public.genius_reserve_effect(p_key text,p_ws text,p_grant uuid) returns boolean
language plpgsql security definer set search_path to 'public','pg_temp' as $$
declare inserted integer;
begin
  perform 1 from public.genius_workflow_grants g where g.id=p_grant and g.workspace_id=p_ws and g.status='active' and g.expires_at>now() for update;
  if not found then return false; end if;
  insert into public.genius_workflow_effects(effect_key,workspace_id,grant_id,state) values(p_key,p_ws,p_grant,'reserved') on conflict(effect_key) do nothing;
  get diagnostics inserted=row_count;
  return inserted=1;
end $$;
-- Atomic version creation, standing approval and retirement of previous grants for this lineage.
create or replace function public.genius_activate_workflow_rule(p_ws text,p_lineage text,p_definition jsonb,p_digest text,p_approver uuid,p_portal text,p_limits jsonb,p_expires timestamptz) returns jsonb
language plpgsql security definer set search_path to 'public','pg_temp' as $$
declare rev public.genius_workflow_revisions; g public.genius_workflow_grants; n integer;
begin
  if p_expires is null or p_expires<=now() or p_expires>now()+interval '90 days' then raise exception 'invalid expiry'; end if;
  if p_limits->>'perRun' is null or p_limits->>'perDay' is null or (p_limits->>'perRun')::integer not between 1 and 50 or (p_limits->>'perDay')::integer not between 1 and 1000 or jsonb_typeof(p_limits->'tools') is distinct from 'array' then raise exception 'invalid limits'; end if;
  perform pg_advisory_xact_lock(hashtextextended(p_ws||':'||p_lineage,0));
  select coalesce(max(revision),0)+1 into n from public.genius_workflow_revisions where workspace_id=p_ws and lineage_id=p_lineage;
  update public.genius_workflow_grants g0 set status='revoked',revoked_at=now() from public.genius_workflow_revisions r where g0.revision_id=r.id and g0.workspace_id=p_ws and r.workspace_id=p_ws and r.lineage_id=p_lineage and g0.status in ('active','paused');
  insert into public.genius_workflow_revisions(workspace_id,lineage_id,revision,definition,digest,created_by) values(p_ws,p_lineage,n,p_definition,p_digest,p_approver) returning * into rev;
  insert into public.genius_workflow_grants(workspace_id,revision_id,approver,portal_id,limits,expires_at) values(p_ws,rev.id,p_approver,p_portal,p_limits,p_expires) returning * into g;
  return jsonb_build_object('id',g.id,'revisionId',rev.id,'revision',n);
end $$;
-- Reserve with an authoritative limit check under the same row lock. A reserved effect is never silently resent.
alter table public.genius_workflow_effects add column if not exists run_key text;
alter table public.genius_workflow_effects add column if not exists tool text;
create index if not exists genius_effect_grant_run on public.genius_workflow_effects(grant_id,run_key);
create or replace function public.genius_reserve_workflow_checked(p_key text,p_ws text,p_grant uuid,p_portal text,p_digest text,p_tool text,p_run text) returns text
language plpgsql security definer set search_path to 'public','pg_temp' as $$
declare g public.genius_workflow_grants; d text; n integer;
begin
  select * into g from public.genius_workflow_grants where id=p_grant for update;
  if not found then return 'no_grant'; end if;
  if g.workspace_id<>p_ws then return 'wrong_workspace'; end if;
  if g.portal_id<>p_portal then return 'wrong_portal'; end if;
  if g.status<>'active' then return 'not_active'; end if;
  if g.expires_at<=now() then return 'expired'; end if;
  select digest into d from public.genius_workflow_revisions where id=g.revision_id and workspace_id=p_ws;
  if d is distinct from p_digest then return 'definition_changed'; end if;
  if p_run is null or p_tool is null or not coalesce(g.limits->'tools' ? p_tool,false) then return 'tool_not_allowed'; end if;
  if exists(select 1 from public.genius_workflow_effects where effect_key=p_key) then return 'already_reserved'; end if;
  if (select count(*) from public.genius_workflow_effects where grant_id=g.id and created_at>=(date_trunc('day',now() at time zone 'UTC') at time zone 'UTC')) >= (g.limits->>'perDay')::integer then return 'daily_limit'; end if;
  if (select count(*) from public.genius_workflow_effects where grant_id=g.id and run_key=p_run) >= (g.limits->>'perRun')::integer then return 'run_limit'; end if;
  insert into public.genius_workflow_effects(effect_key,workspace_id,grant_id,state,run_key,tool) values(p_key,p_ws,p_grant,'reserved',p_run,p_tool) on conflict(effect_key) do nothing;
  get diagnostics n=row_count; return case when n=1 then 'ok' else 'already_reserved' end;
end $$;
revoke all on function public.genius_activate_workflow_rule(text,text,jsonb,text,uuid,text,jsonb,timestamptz), public.genius_reserve_workflow_checked(text,text,uuid,text,text,text,text) from public,anon,authenticated;
grant execute on function public.genius_activate_workflow_rule(text,text,jsonb,text,uuid,text,jsonb,timestamptz), public.genius_reserve_workflow_checked(text,text,uuid,text,text,text,text) to service_role;
commit;
