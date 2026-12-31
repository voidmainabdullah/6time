-- Standing approval for a recurring workflow: immutable revisions, a revocable grant, and one receipt per logical effect.
begin;
create table if not exists public.genius_workflow_revisions (
  id uuid primary key default gen_random_uuid(),
  workspace_id text not null,
  lineage_id text not null,
  revision int not null check (revision > 0),
  definition jsonb not null,
  digest text not null check (length(digest) = 64),
  created_by uuid not null references auth.users(id) on delete restrict,
  created_at timestamptz not null default now(),
  unique (workspace_id, lineage_id, revision)
);
create table if not exists public.genius_workflow_grants (
  id uuid primary key default gen_random_uuid(),
  workspace_id text not null,
  revision_id uuid not null references public.genius_workflow_revisions(id),
  approver uuid not null references auth.users(id) on delete restrict,
  portal_id text not null,
  limits jsonb not null,
  expires_at timestamptz not null,
  status text not null default 'active' check (status in ('active','paused','revoked')),
  created_at timestamptz not null default now(),
  revoked_at timestamptz
);
create unique index if not exists genius_one_active_grant on public.genius_workflow_grants(workspace_id, revision_id) where status = 'active';
create table if not exists public.genius_workflow_effects (
  effect_key text primary key,
  workspace_id text not null,
  grant_id uuid not null references public.genius_workflow_grants(id),
  state text not null check (state in ('reserved','dispatching','accepted','verified','failed','unknown')),
  provider_ref text,
  attempts int not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists genius_workflow_effects_ws on public.genius_workflow_effects(workspace_id, created_at desc);
alter table public.genius_workflow_revisions enable row level security;
alter table public.genius_workflow_grants enable row level security;
alter table public.genius_workflow_effects enable row level security;
revoke all on public.genius_workflow_revisions, public.genius_workflow_grants, public.genius_workflow_effects from public, anon, authenticated;
grant select, insert on public.genius_workflow_revisions to service_role;
grant select, insert, update on public.genius_workflow_grants, public.genius_workflow_effects to service_role;
-- reserving a logical effect is atomic: the second caller gets nothing back, so it cannot dispatch again
create or replace function public.genius_reserve_effect(p_key text, p_ws text, p_grant uuid) returns boolean
language plpgsql security definer set search_path = public as $$
declare ok boolean;
begin
  insert into public.genius_workflow_effects(effect_key, workspace_id, grant_id, state)
  select p_key, p_ws, g.id, 'reserved' from public.genius_workflow_grants g
   where g.id = p_grant and g.workspace_id = p_ws and g.status = 'active' and g.expires_at > now()
  on conflict (effect_key) do nothing;
  get diagnostics ok = row_count;
  return ok;
end $$;
revoke all on function public.genius_reserve_effect(text, text, uuid) from public, anon, authenticated;
grant execute on function public.genius_reserve_effect(text, text, uuid) to service_role;
commit;
