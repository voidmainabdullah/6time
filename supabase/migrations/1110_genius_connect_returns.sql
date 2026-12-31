-- A request waiting for an app connection, so the person returns to the same chat and it resumes once, without retyping.
-- Only the SHA-256 of the opaque single-use reference is stored; the reference itself travels only in the callback address.
-- Service-only: the authenticated application server binds the verified user, workspace and fresh connected account.
begin;
create table if not exists public.genius_connect_returns (
  ref_hash text primary key check (ref_hash ~ '^[a-f0-9]{64}$'),
  workspace_id text not null references public.workspaces(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  thread_id text not null check (thread_id ~ '^[A-Za-z0-9_-]{1,80}$'),
  provider text not null check (provider ~ '^[a-z0-9_]{1,60}$'),
  message text not null check (length(message) between 1 and 4000),
  revision integer not null default 0 check (revision >= 0),
  expires_at timestamptz not null,
  claimed_at timestamptz,
  cancelled_at timestamptz,
  created_at timestamptz not null default now()
);
alter table public.genius_connect_returns enable row level security;
revoke all on public.genius_connect_returns from public, anon, authenticated;
create index if not exists genius_connect_returns_owner_idx on public.genius_connect_returns (workspace_id, user_id, created_at desc);
commit;
