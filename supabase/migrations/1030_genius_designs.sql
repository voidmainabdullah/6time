-- Zedue 1030: unfinished CRM designs that last.
--
-- The draft that is being refined (genius_drafts) lives 30 minutes and a pending approval (its checkpoint) a day. This keeps what both were
-- about for as long as the person wants it: every revision, what was asked for and refused, open questions, and what was last carried out.
-- Nothing in here can be executed or approved: the app checks a design against the workspace as it is and asks for a new approval.
--
--   genius_designs             one design of one person in one workspace
--   genius_design_revisions    every version of it, only ever added to
--
-- All access is through the functions below, run as the signed-in person. The tables themselves are granted to nobody.
-- Additive and idempotent. Requires 0300 and 1010. Rollback: supabase/rollback/1030_genius_designs.down.sql

create table if not exists public.genius_designs (
  workspace_id text not null references public.workspaces (id) on delete cascade,
  user_id uuid not null references auth.users (id) on delete cascade,
  id text not null check (id ~ '^[A-Za-z0-9_-]{1,100}$'),
  -- the conversation it came from: deleted together with it
  thread_id text check (thread_id is null or length(thread_id) <= 60),
  -- what it is known by right now: the draft in the preview, or the plan that waits (and the hash of that plan)
  ref text check (ref is null or length(ref) <= 100),
  plan_hash text check (plan_hash is null or plan_hash ~ '^[0-9a-f]{64}$'),
  kind text not null check (kind in ('blueprint', 'plan')),
  title text not null default '' check (length(title) <= 200),
  state jsonb not null default '{}'::jsonb check (jsonb_typeof(state) = 'object' and length(state::text) <= 100000),
  version integer not null default 1,
  revision integer not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (workspace_id, user_id, id)
);
create index if not exists genius_designs_recent_idx on public.genius_designs (workspace_id, user_id, updated_at desc);
create index if not exists genius_designs_ref_idx on public.genius_designs (workspace_id, user_id, ref);
create index if not exists genius_designs_thread_idx on public.genius_designs (workspace_id, thread_id);

create table if not exists public.genius_design_revisions (
  workspace_id text not null,
  user_id uuid not null,
  design_id text not null,
  revision integer not null,
  content jsonb not null check (length(content::text) <= 1000000),
  instruction text not null default '' check (length(instruction) <= 4000),
  -- the modules and fields it was designed against
  base jsonb not null default '{}'::jsonb check (length(base::text) <= 1000000),
  created_at timestamptz not null default now(),
  primary key (workspace_id, user_id, design_id, revision),
  foreign key (workspace_id, user_id, design_id) references public.genius_designs (workspace_id, user_id, id) on delete cascade
);

alter table public.genius_designs enable row level security;
alter table public.genius_design_revisions enable row level security;
revoke all on public.genius_designs, public.genius_design_revisions from public, anon, authenticated;

/**
 * Saves the design at the version the caller read (0: it is new). A stale version stores nothing and answers with the current one. A new
 * revision is only added when the content is different from the newest one.
 */
create or replace function public.genius_design_save(p_workspace text, p_id text, p_kind text, p_title text, p_state jsonb, p_expected integer, p_content jsonb default null, p_instruction text default '', p_base jsonb default '{}'::jsonb, p_thread text default null, p_ref text default null, p_plan_hash text default null)
returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare
  uid uuid := public.crm_require_permission(p_workspace, 'workspace.read');
  d public.genius_designs;
  newest jsonb;
begin
  perform pg_advisory_xact_lock(hashtextextended(p_workspace || '/' || uid::text || '/' || p_id, 1030));
  select * into d from public.genius_designs where workspace_id = p_workspace and user_id = uid and id = p_id for update;
  if coalesce(d.version, 0) <> coalesce(p_expected, 0) then
    return jsonb_build_object('ok', false, 'version', coalesce(d.version, 0));
  end if;
  -- a conversation that was deleted does not come back through its design
  if exists (select 1 from public.genius_tombstones where user_id = uid and kind = 'thread' and ref = p_workspace || '/' || coalesce(p_thread, d.thread_id)) then
    return jsonb_build_object('ok', false, 'version', 0, 'deleted', true);
  end if;
  if d.id is null then
    if p_content is null then
      return jsonb_build_object('ok', false, 'version', 0);
    end if;
    insert into public.genius_designs (workspace_id, user_id, id, kind, thread_id) values (p_workspace, uid, p_id, p_kind, p_thread) returning * into d;
  else
    d.version := d.version + 1;
  end if;
  if p_content is not null then
    select content into newest from public.genius_design_revisions where workspace_id = p_workspace and user_id = uid and design_id = p_id and revision = d.revision;
    if newest is distinct from p_content then
      d.revision := d.revision + 1;
      insert into public.genius_design_revisions (workspace_id, user_id, design_id, revision, content, instruction, base)
      values (p_workspace, uid, p_id, d.revision, p_content, left(coalesce(p_instruction, ''), 4000), coalesce(p_base, '{}'::jsonb));
    end if;
  end if;
  update public.genius_designs set version = d.version, revision = d.revision, title = left(coalesce(nullif(p_title, ''), title), 200), state = coalesce(p_state, state),
    thread_id = coalesce(p_thread, thread_id), ref = coalesce(p_ref, ref), plan_hash = coalesce(p_plan_hash, plan_hash), updated_at = now()
  where workspace_id = p_workspace and user_id = uid and id = p_id;
  return jsonb_build_object('ok', true, 'id', p_id, 'version', d.version, 'revision', d.revision);
end;
$$;

/** one design with one of its revisions (the newest unless asked), found by its id, by what it is known as now, or by its plan; null when there is none */
create or replace function public.genius_design_open(p_workspace text, p_id text default null, p_ref text default null, p_plan_hash text default null, p_revision integer default null)
returns jsonb language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  uid uuid := public.crm_require_permission(p_workspace, 'workspace.read');
  d public.genius_designs;
begin
  select * into d from public.genius_designs where workspace_id = p_workspace and user_id = uid
    and (id = p_id or (p_id is null and p_ref is not null and ref = p_ref) or (p_id is null and p_ref is null and plan_hash = p_plan_hash))
  order by updated_at desc limit 1;
  if d.id is null then
    return null;
  end if;
  return (select jsonb_build_object('id', d.id, 'kind', d.kind, 'title', d.title, 'state', d.state, 'version', d.version, 'revision', r.revision, 'latest', d.revision, 'threadId', d.thread_id,
      'ref', d.ref, 'planHash', d.plan_hash, 'createdAt', d.created_at, 'updatedAt', d.updated_at, 'content', r.content, 'base', r.base, 'instruction', r.instruction,
      'history', (select jsonb_agg(jsonb_build_object('revision', h.revision, 'instruction', h.instruction, 'at', h.created_at) order by h.revision) from (
        select * from public.genius_design_revisions x where x.workspace_id = d.workspace_id and x.user_id = uid and x.design_id = d.id order by x.revision desc limit 100) h))
    from public.genius_design_revisions r where r.workspace_id = d.workspace_id and r.user_id = uid and r.design_id = d.id and r.revision = coalesce(p_revision, d.revision));
end;
$$;

create or replace function public.genius_designs_list(p_workspace text, p_limit integer default 50)
returns jsonb language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  uid uuid := public.crm_require_permission(p_workspace, 'workspace.read');
begin
  return coalesce((select jsonb_agg(jsonb_build_object('id', x.id, 'kind', x.kind, 'title', x.title, 'revision', x.revision, 'updatedAt', x.updated_at, 'outcome', x.state -> 'outcome') order by x.updated_at desc)
    from (select * from public.genius_designs where workspace_id = p_workspace and user_id = uid order by updated_at desc limit least(greatest(coalesce(p_limit, 50), 1), 200)) x), '[]'::jsonb);
end;
$$;

create or replace function public.genius_design_delete(p_workspace text, p_id text)
returns boolean language plpgsql security definer set search_path = public, pg_temp as $$
declare
  uid uuid := public.crm_require_permission(p_workspace, 'workspace.read');
begin
  delete from public.genius_designs where workspace_id = p_workspace and user_id = uid and id = p_id;
  return found;
end;
$$;

/** a design holds words of its conversation, so it goes when the conversation is deleted for good */
create or replace function public.genius_designs_with_thread()
returns trigger language plpgsql security definer set search_path = public, pg_temp as $$
begin
  delete from public.genius_designs where workspace_id = old.workspace_id and thread_id = old.id;
  return old;
end;
$$;
drop trigger if exists genius_designs_with_thread on public.genius_threads;
create trigger genius_designs_with_thread after delete on public.genius_threads for each row execute function public.genius_designs_with_thread();

revoke all on function public.genius_design_save(text, text, text, text, jsonb, integer, jsonb, text, jsonb, text, text, text) from public, anon;
revoke all on function public.genius_design_open(text, text, text, text, integer) from public, anon;
revoke all on function public.genius_designs_list(text, integer) from public, anon;
revoke all on function public.genius_design_delete(text, text) from public, anon;
revoke all on function public.genius_designs_with_thread() from public, anon, authenticated;
grant execute on function public.genius_design_save(text, text, text, text, jsonb, integer, jsonb, text, jsonb, text, text, text) to authenticated;
grant execute on function public.genius_design_open(text, text, text, text, integer) to authenticated;
grant execute on function public.genius_designs_list(text, integer) to authenticated;
grant execute on function public.genius_design_delete(text, text) to authenticated;
