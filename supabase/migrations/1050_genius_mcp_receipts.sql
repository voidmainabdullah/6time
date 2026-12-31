-- One claim per approved Composio write. No credentials, request payloads or results.
begin;
create table if not exists public.genius_mcp_receipts (
  approval_digest text primary key check (length(approval_digest) = 64),
  workspace_id text not null,
  user_id uuid not null references auth.users(id) on delete cascade,
  toolkit text not null,
  tool text not null,
  state text not null check (state in ('dispatching','accepted','failed','unknown')),
  created_at timestamptz not null default now(),
  finished_at timestamptz
);
alter table public.genius_mcp_receipts enable row level security;
revoke all on public.genius_mcp_receipts from public, anon, authenticated;
grant select, insert, update on public.genius_mcp_receipts to service_role;
create index if not exists genius_mcp_receipts_ws_time on public.genius_mcp_receipts(workspace_id,created_at desc);
commit;
