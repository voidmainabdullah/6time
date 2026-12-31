-- Zedue 1010: Genius conversations that last.
--
-- Until now a workspace had ONE saved chat per person: a single jsonb document, rewritten whole on every save and emptied by "New chat". Here a
-- person has any number of conversations, each a list of messages that are added and changed one at a time.
--
--   genius_threads         one conversation. In this app a project IS a workspace, so a thread belongs to a workspace and there is no project column
--   genius_thread_members  who else may see a shared conversation. Belonging to the workspace, or administering it, is never enough
--   genius_messages        the messages. `seq` is the order of the conversation; `change_seq` moves on every insert, edit and delete
--   genius_turn_requests   one row per message sent to the assistant: the claim that makes a repeated send harmless, and its outcome
--   genius_thread_state    what is still open in the conversation, with the message it was worked out up to
--   genius_memory_prefs    "do not remember things about me"
--   genius_tombstones      that something was deleted, and when. Never what it was
--
-- Both sequence numbers are handed out while the thread row is locked, so a slow transaction can never commit a lower number after a reader has
-- already seen a higher one: "everything after my cursor" is complete.
--
-- All access is through the functions below, run as the signed-in person. The tables themselves are granted to nobody.
-- Additive and idempotent. Requires 0300, 0450, 0500 and 1000. Rollback: supabase/rollback/1010_genius_threads.down.sql

create table if not exists public.genius_threads (
  workspace_id text not null references public.workspaces (id) on delete cascade,
  id text not null check (id ~ '^[A-Za-z0-9_-]{8,60}$'),
  owner_id uuid not null references auth.users (id) on delete cascade,
  access text not null default 'private' check (access in ('private', 'shared')),
  title text not null default '' check (length(title) <= 200),
  status text not null default 'active' check (status in ('active', 'archived')),
  last_seq bigint not null default 0,
  change_seq bigint not null default 0,
  source text not null default 'app' check (source in ('app', 'legacy')),
  -- an imported conversation whose beginning was already gone when it was imported
  incomplete boolean not null default false,
  legacy_key text check (legacy_key is null or length(legacy_key) <= 200),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  last_activity_at timestamptz not null default now(),
  primary key (workspace_id, id)
);
create index if not exists genius_threads_recent_idx on public.genius_threads (workspace_id, owner_id, last_activity_at desc, id desc);
create unique index if not exists genius_threads_legacy_idx on public.genius_threads (workspace_id, owner_id, legacy_key) where legacy_key is not null;

create table if not exists public.genius_thread_members (
  workspace_id text not null,
  thread_id text not null,
  user_id uuid not null,
  role text not null default 'viewer' check (role in ('viewer', 'editor')),
  added_at timestamptz not null default now(),
  primary key (workspace_id, thread_id, user_id),
  foreign key (workspace_id, thread_id) references public.genius_threads (workspace_id, id) on delete cascade,
  -- leaving the workspace ends every share with it
  foreign key (workspace_id, user_id) references public.workspace_members (workspace_id, user_id) on delete cascade
);
create index if not exists genius_thread_members_user_idx on public.genius_thread_members (user_id, workspace_id);

create table if not exists public.genius_messages (
  workspace_id text not null,
  thread_id text not null,
  id text not null check (id ~ '^[A-Za-z0-9_-]{1,80}$'),
  seq bigint not null,
  change_seq bigint not null,
  revision integer not null default 1,
  actor_id uuid references auth.users (id) on delete set null,
  role text not null check (role in ('user', 'assistant', 'card')),
  kind text not null check (kind ~ '^[A-Za-z]{2,30}$'),
  turn_id text check (turn_id is null or length(turn_id) <= 80),
  -- what the chat shows. Text of up to 40,000 characters, the most a person may send
  payload jsonb not null check (jsonb_typeof(payload) = 'object' and octet_length(payload::text) <= 600000),
  body text not null default '' check (length(body) <= 41000),
  state text not null default 'final' check (state in ('pending', 'final', 'partial', 'failed')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  fts tsvector generated always as (to_tsvector('simple', left(body, 40000))) stored,
  primary key (workspace_id, thread_id, id),
  unique (workspace_id, thread_id, seq),
  foreign key (workspace_id, thread_id) references public.genius_threads (workspace_id, id) on delete cascade
);
create index if not exists genius_messages_change_idx on public.genius_messages (workspace_id, thread_id, change_seq);
create index if not exists genius_messages_fts_idx on public.genius_messages using gin (fts);

create table if not exists public.genius_turn_requests (
  workspace_id text not null,
  actor_id uuid not null references auth.users (id) on delete cascade,
  thread_id text not null,
  request_id text not null check (request_id ~ '^[A-Za-z0-9_-]{8,64}$'),
  input_hash text not null check (length(input_hash) = 64),
  state text not null default 'pending' check (state in ('pending', 'done', 'failed')),
  message_id text not null,
  reply_id text not null,
  attempt integer not null default 1,
  error_code text check (error_code is null or length(error_code) <= 80),
  -- until when somebody is presumably still working on it; a pending turn past this is shown as interrupted
  lease_until timestamptz not null default now() + interval '5 minutes',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (workspace_id, actor_id, thread_id, request_id),
  foreign key (workspace_id, thread_id) references public.genius_threads (workspace_id, id) on delete cascade
);

create table if not exists public.genius_thread_state (
  workspace_id text not null,
  thread_id text not null,
  version integer not null default 1,
  -- the last message this was worked out from; everything after it is read as it is
  through_seq bigint not null default 0,
  state jsonb not null default '{}'::jsonb check (jsonb_typeof(state) = 'object' and octet_length(state::text) <= 100000),
  updated_at timestamptz not null default now(),
  primary key (workspace_id, thread_id),
  foreign key (workspace_id, thread_id) references public.genius_threads (workspace_id, id) on delete cascade
);

create table if not exists public.genius_memory_prefs (
  user_id uuid primary key references auth.users (id) on delete cascade,
  memory_off boolean not null default false,
  updated_at timestamptz not null default now()
);

-- no foreign keys on purpose: a tombstone has to outlive what it is about
create table if not exists public.genius_tombstones (
  user_id uuid not null,
  kind text not null check (kind in ('thread', 'memory')),
  ref text not null check (length(ref) <= 200),
  deleted_at timestamptz not null default now(),
  primary key (user_id, kind, ref)
);

alter table public.genius_threads enable row level security;
alter table public.genius_thread_members enable row level security;
alter table public.genius_messages enable row level security;
alter table public.genius_turn_requests enable row level security;
alter table public.genius_thread_state enable row level security;
alter table public.genius_memory_prefs enable row level security;
alter table public.genius_tombstones enable row level security;
revoke all on public.genius_threads, public.genius_thread_members, public.genius_messages, public.genius_turn_requests, public.genius_thread_state, public.genius_memory_prefs, public.genius_tombstones from public, anon, authenticated;

-- ---------------------------------------------------------------- who may do what
/** what a person is in a conversation: owner, editor, viewer, or null (which every function answers with "not found") */
create or replace function public.genius_thread_role(p_workspace text, p_thread text, p_user uuid)
returns text language sql stable security definer set search_path = public, pg_temp as $$
  select case when t.owner_id = p_user then 'owner' when t.access = 'shared' then m.role end
  from public.genius_threads t
  left join public.genius_thread_members m on m.workspace_id = t.workspace_id and m.thread_id = t.id and m.user_id = p_user
  where t.workspace_id = p_workspace and t.id = p_thread;
$$;

/** the signed-in person, once they are an active member of the workspace and hold at least this role in the conversation */
create or replace function public.genius_thread_require(p_workspace text, p_thread text, p_need text)
returns uuid language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  uid uuid := public.crm_require_permission(p_workspace, 'workspace.read');
  r text := public.genius_thread_role(p_workspace, p_thread, uid);
begin
  if r is null then
    perform public.crm_raise('ZD404', 'not_found', jsonb_build_object('entity', 'thread'));
  end if;
  if (p_need = 'owner' and r <> 'owner') or (p_need = 'editor' and r = 'viewer') then
    perform public.crm_raise('ZD403', 'forbidden', jsonb_build_object('entity', 'thread'));
  end if;
  return uid;
end;
$$;

create or replace function public.genius_thread_json(t public.genius_threads, p_user uuid)
returns jsonb language sql stable set search_path = public, pg_temp as $$
  select jsonb_build_object('id', t.id, 'title', t.title, 'status', t.status, 'access', t.access, 'mine', t.owner_id = p_user, 'lastSeq', t.last_seq, 'cursor', t.change_seq,
    'incomplete', t.incomplete, 'source', t.source, 'createdAt', t.created_at, 'lastActivityAt', t.last_activity_at);
$$;
create or replace function public.genius_message_json(m public.genius_messages)
returns jsonb language sql immutable set search_path = public, pg_temp as $$
  select case when m.deleted_at is not null then jsonb_build_object('id', m.id, 'seq', m.seq, 'change', m.change_seq, 'rev', m.revision, 'deleted', true)
    else jsonb_build_object('id', m.id, 'seq', m.seq, 'change', m.change_seq, 'rev', m.revision, 'state', m.state, 'turnId', m.turn_id, 'at', m.created_at, 'item', m.payload) end;
$$;
create or replace function public.genius_role_of(p_kind text)
returns text language sql immutable as $$ select case when p_kind = 'user' then 'user' when p_kind = 'assistant' then 'assistant' else 'card' end; $$;
/** an answer that was cut off or failed can still be completed by sending the same request again; anything else is final */
create or replace function public.genius_state_of(p_item jsonb)
returns text language sql immutable as $$ select case when p_item ->> 'incomplete' = 'true' then 'partial' when p_item ? 'failure' then 'failed' else 'final' end; $$;
/** the words of a chat item, for search */
create or replace function public.genius_body_of(p_item jsonb)
returns text language sql immutable as $$ select left(concat_ws(' ', nullif(p_item ->> 'text', ''), nullif(p_item ->> 'request', ''), nullif(p_item ->> 'response', '')), 40000); $$;

/** creates the conversation when it is new, and locks it: from here on the caller is the only one handing out its sequence numbers */
create or replace function public.genius_thread_open_for_write(p_workspace text, p_thread text, p_title text)
returns public.genius_threads language plpgsql security definer set search_path = public, pg_temp as $$
declare
  uid uuid := public.crm_require_permission(p_workspace, 'workspace.read');
  t public.genius_threads;
begin
  if p_thread is null or p_thread !~ '^[A-Za-z0-9_-]{8,60}$' then
    perform public.crm_raise('ZD422', 'validation_failed', jsonb_build_object('thread', 'Invalid id'));
  end if;
  -- a deleted conversation stays deleted: a tab that was still open cannot bring it back
  if exists (select 1 from public.genius_tombstones where user_id = uid and kind = 'thread' and ref = p_workspace || '/' || p_thread) then
    perform public.crm_raise('ZD404', 'thread_deleted', jsonb_build_object('entity', 'thread'), 'This chat was deleted.');
  end if;
  insert into public.genius_threads (workspace_id, id, owner_id, title) values (p_workspace, p_thread, uid, left(coalesce(p_title, ''), 200)) on conflict do nothing;
  select * into t from public.genius_threads where workspace_id = p_workspace and id = p_thread for update;
  perform public.genius_thread_require(p_workspace, p_thread, 'editor');
  return t;
end;
$$;

-- ---------------------------------------------------------------- reading
create or replace function public.genius_threads_list(p_workspace text, p_status text default 'active', p_query text default null, p_before timestamptz default null, p_before_id text default null, p_limit integer default 30)
returns jsonb language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  uid uuid := public.crm_require_permission(p_workspace, 'workspace.read');
  n integer := least(greatest(coalesce(p_limit, 30), 1), 100);
  q text := nullif(trim(coalesce(p_query, '')), '');
  tsq tsquery := case when q is null then null else plainto_tsquery('simple', left(q, 200)) end;
begin
  return coalesce((select jsonb_agg(public.genius_thread_json(x.t, uid) order by (x.t).last_activity_at desc, (x.t).id desc) from (
    select t from public.genius_threads t
    where t.workspace_id = p_workspace and public.genius_thread_role(t.workspace_id, t.id, uid) is not null and t.status = coalesce(p_status, 'active')
      and (p_before is null or (t.last_activity_at, t.id) < (p_before, coalesce(p_before_id, '')))
      and (q is null or position(lower(q) in lower(t.title)) > 0
        or exists (select 1 from public.genius_messages m where m.workspace_id = t.workspace_id and m.thread_id = t.id and m.deleted_at is null and m.fts @@ tsq))
    order by t.last_activity_at desc, t.id desc limit n) x), '[]'::jsonb);
end;
$$;

/** one page of messages, oldest first: the newest ones, or those before a sequence number */
create or replace function public.genius_thread_page(p_workspace text, p_thread text, p_before bigint default null, p_limit integer default 60)
returns jsonb language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  n integer := least(greatest(coalesce(p_limit, 60), 1), 200);
begin
  perform public.genius_thread_require(p_workspace, p_thread, 'viewer');
  return coalesce((select jsonb_agg(public.genius_message_json(x.m) order by (x.m).seq) from (
    select m from public.genius_messages m where m.workspace_id = p_workspace and m.thread_id = p_thread and m.deleted_at is null and (p_before is null or m.seq < p_before)
    order by m.seq desc limit n) x), '[]'::jsonb);
end;
$$;

/** everything a returning page needs, in one call. Without an id: the person's most recent conversation here (null when there is none) */
create or replace function public.genius_thread_open(p_workspace text, p_thread text default null, p_limit integer default 60)
returns jsonb language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  uid uuid := public.crm_require_permission(p_workspace, 'workspace.read');
  t public.genius_threads;
begin
  if p_thread is null then
    select * into t from public.genius_threads where workspace_id = p_workspace and owner_id = uid and status = 'active' order by last_activity_at desc, id desc limit 1;
    if not found then
      return jsonb_build_object('thread', null);
    end if;
  else
    perform public.genius_thread_require(p_workspace, p_thread, 'viewer');
    select * into t from public.genius_threads where workspace_id = p_workspace and id = p_thread;
  end if;
  return jsonb_build_object('thread', public.genius_thread_json(t, uid), 'messages', public.genius_thread_page(p_workspace, t.id, null, p_limit),
    'state', (select jsonb_build_object('version', s.version, 'throughSeq', s.through_seq, 'state', s.state) from public.genius_thread_state s where s.workspace_id = p_workspace and s.thread_id = t.id),
    'turns', coalesce((select jsonb_agg(jsonb_build_object('requestId', r.request_id, 'messageId', r.message_id, 'replyId', r.reply_id, 'state', r.state, 'expired', r.lease_until < now()) order by r.created_at)
      from public.genius_turn_requests r where r.workspace_id = p_workspace and r.thread_id = t.id and r.actor_id = uid and r.state = 'pending'), '[]'::jsonb));
end;
$$;

/** what changed after a cursor (new, edited and deleted), in the order it changed */
create or replace function public.genius_thread_changes(p_workspace text, p_thread text, p_after bigint, p_limit integer default 200)
returns jsonb language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  n integer := least(greatest(coalesce(p_limit, 200), 1), 500);
  items jsonb;
  top bigint;
begin
  perform public.genius_thread_require(p_workspace, p_thread, 'viewer');
  select change_seq into top from public.genius_threads where workspace_id = p_workspace and id = p_thread;
  select coalesce(jsonb_agg(public.genius_message_json(x.m) order by (x.m).change_seq), '[]'::jsonb) into items from (
    select m from public.genius_messages m where m.workspace_id = p_workspace and m.thread_id = p_thread and m.change_seq > coalesce(p_after, 0) order by m.change_seq limit n) x;
  return jsonb_build_object('messages', items, 'cursor', case when jsonb_array_length(items) = n then (items -> -1 ->> 'change')::bigint else top end, 'more', jsonb_array_length(items) = n);
end;
$$;

/** search in what was said, newest first, each hit with its conversation, its number and its date */
create or replace function public.genius_messages_search(p_workspace text, p_query text, p_from timestamptz default null, p_to timestamptz default null, p_limit integer default 20)
returns jsonb language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  uid uuid := public.crm_require_permission(p_workspace, 'workspace.read');
  tsq tsquery := plainto_tsquery('simple', left(coalesce(p_query, ''), 200));
begin
  return coalesce((select jsonb_agg(jsonb_build_object('threadId', x.thread_id, 'title', x.title, 'id', x.id, 'seq', x.seq, 'rev', x.revision, 'role', x.role, 'at', x.created_at, 'text', left(x.body, 600)) order by x.created_at desc, x.seq desc) from (
    select m.thread_id, t.title, m.id, m.seq, m.revision, m.role, m.created_at, m.body from public.genius_messages m
    join public.genius_threads t on t.workspace_id = m.workspace_id and t.id = m.thread_id
    where m.workspace_id = p_workspace and public.genius_thread_role(m.workspace_id, m.thread_id, uid) is not null and m.deleted_at is null and m.role <> 'card'
      and (numnode(tsq) = 0 or m.fts @@ tsq) and (p_from is null or m.created_at >= p_from) and (p_to is null or m.created_at < p_to)
    order by m.created_at desc, m.seq desc limit least(greatest(coalesce(p_limit, 20), 1), 50)) x), '[]'::jsonb);
end;
$$;

-- ---------------------------------------------------------------- writing
/**
 * Saves chat items one by one. Each names the revision it was based on (`base`, 0 for a new one); an item somebody else changed meanwhile is
 * not touched and comes back under `conflicts` with its current content. `p_removed` deletes items by id. All of it is one transaction.
 */
create or replace function public.genius_thread_sync(p_workspace text, p_thread text, p_items jsonb, p_removed jsonb default '[]'::jsonb, p_title text default null)
returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare
  uid uuid := auth.uid();
  t public.genius_threads;
  it jsonb;
  old public.genius_messages;
  saved jsonb := '[]'::jsonb;
  conflicts jsonb := '[]'::jsonb;
  item jsonb;
  s bigint;
  c bigint;
  touched boolean := false;
begin
  if jsonb_typeof(p_items) is distinct from 'array' or jsonb_array_length(p_items) > 200 or jsonb_typeof(coalesce(p_removed, '[]'::jsonb)) <> 'array' or jsonb_array_length(coalesce(p_removed, '[]'::jsonb)) > 500 then
    perform public.crm_raise('ZD422', 'validation_failed', jsonb_build_object('items', 'At most 200 items at a time'));
  end if;
  t := public.genius_thread_open_for_write(p_workspace, p_thread, p_title);
  s := t.last_seq; c := t.change_seq;
  for it in select * from jsonb_array_elements(p_items) loop
    item := it -> 'item';
    if jsonb_typeof(item) is distinct from 'object' or coalesce(item ->> 'id', '') !~ '^[A-Za-z0-9_-]{1,80}$' or coalesce(item ->> 'kind', '') !~ '^[A-Za-z]{2,30}$' then
      perform public.crm_raise('ZD422', 'validation_failed', jsonb_build_object('items', 'Every item needs an id and a kind'));
    end if;
    if length(coalesce(item ->> 'text', '')) > 40001 or octet_length(item::text) > 600000 then
      perform public.crm_raise('ZD422', 'message_too_long', jsonb_build_object('id', item ->> 'id'), 'A message can be at most 40,000 characters.');
    end if;
    select * into old from public.genius_messages where workspace_id = p_workspace and thread_id = p_thread and id = item ->> 'id';
    if not found then
      s := s + 1; c := c + 1; touched := true;
      insert into public.genius_messages (workspace_id, thread_id, id, seq, change_seq, actor_id, role, kind, payload, body, state)
      values (p_workspace, p_thread, item ->> 'id', s, c, uid, public.genius_role_of(item ->> 'kind'), item ->> 'kind', item, public.genius_body_of(item), public.genius_state_of(item)) returning * into old;
    elsif old.deleted_at is null and old.payload = item then
      null; -- already stored exactly like this
    elsif old.deleted_at is not null or old.revision <> coalesce((it ->> 'base')::integer, 0) then
      conflicts := conflicts || jsonb_build_array(public.genius_message_json(old));
      continue;
    elsif old.actor_id is distinct from uid and t.owner_id is distinct from uid then
      -- in a shared conversation nobody rewrites somebody else's words
      conflicts := conflicts || jsonb_build_array(public.genius_message_json(old));
      continue;
    else
      c := c + 1; touched := true;
      update public.genius_messages set payload = item, kind = item ->> 'kind', role = public.genius_role_of(item ->> 'kind'), body = public.genius_body_of(item), revision = revision + 1, change_seq = c, updated_at = now(),
        state = public.genius_state_of(item)
      where workspace_id = p_workspace and thread_id = p_thread and id = old.id returning * into old;
    end if;
    saved := saved || jsonb_build_array(jsonb_build_object('id', old.id, 'seq', old.seq, 'rev', old.revision));
  end loop;
  for old in select m.* from public.genius_messages m where m.workspace_id = p_workspace and m.thread_id = p_thread and m.deleted_at is null and m.id in (select jsonb_array_elements_text(coalesce(p_removed, '[]'::jsonb))) and (m.actor_id = uid or t.owner_id = uid) order by m.seq loop
    c := c + 1; touched := true;
    -- the words go at once; the empty row stays so that other devices learn of it
    update public.genius_messages set deleted_at = now(), payload = '{}'::jsonb, body = '', revision = revision + 1, change_seq = c, updated_at = now() where workspace_id = p_workspace and thread_id = p_thread and id = old.id;
  end loop;
  if touched then
    update public.genius_threads set last_seq = s, change_seq = c, updated_at = now(), last_activity_at = now(), status = 'active', title = case when title = '' then left(coalesce(p_title, ''), 200) else title end
    where workspace_id = p_workspace and id = p_thread;
  end if;
  return jsonb_build_object('threadId', p_thread, 'saved', saved, 'conflicts', conflicts, 'cursor', c, 'before', t.change_seq);
end;
$$;

/**
 * A message is sent to the assistant: the message, the claim on its request id, and the places of its activity line and its answer are
 * stored together or not at all. The same request again returns what happened to it; the same id for different words is refused.
 */
create or replace function public.genius_turn_accept(p_workspace text, p_thread text, p_request text, p_hash text, p_message jsonb, p_reply_id text, p_rail_id text default null, p_title text default null)
returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare
  uid uuid := auth.uid();
  t public.genius_threads;
  r public.genius_turn_requests;
  m public.genius_messages;
  s bigint;
  c bigint;
begin
  if coalesce(p_request, '') !~ '^[A-Za-z0-9_-]{8,64}$' or coalesce(p_hash, '') !~ '^[0-9a-f]{64}$' or coalesce(p_reply_id, '') !~ '^[A-Za-z0-9_-]{1,80}$' or coalesce(p_message ->> 'id', '') !~ '^[A-Za-z0-9_-]{1,80}$'
     or p_message ->> 'id' = p_reply_id or (p_rail_id is not null and (p_rail_id !~ '^[A-Za-z0-9_-]{1,80}$' or p_rail_id in (p_reply_id, p_message ->> 'id'))) then
    perform public.crm_raise('ZD422', 'validation_failed', jsonb_build_object('request', 'Invalid ids'));
  end if;
  if length(coalesce(p_message ->> 'text', '')) > 40000 then
    perform public.crm_raise('ZD422', 'message_too_long', jsonb_build_object('id', p_message ->> 'id'), 'A message can be at most 40,000 characters.');
  end if;
  t := public.genius_thread_open_for_write(p_workspace, p_thread, p_title);
  select * into r from public.genius_turn_requests where workspace_id = p_workspace and actor_id = uid and thread_id = p_thread and request_id = p_request;
  if found then
    if r.input_hash <> p_hash then
      perform public.crm_raise('ZD409', 'request_conflict', jsonb_build_object('requestId', p_request), 'This request was already sent with different words.');
    end if;
    select * into m from public.genius_messages where workspace_id = p_workspace and thread_id = p_thread and id = r.reply_id and deleted_at is null;
    if r.state <> 'done' then
      update public.genius_turn_requests set state = 'pending', attempt = attempt + 1, error_code = null, lease_until = now() + interval '5 minutes', updated_at = now()
      where workspace_id = p_workspace and actor_id = uid and thread_id = p_thread and request_id = p_request returning * into r;
    end if;
    return jsonb_build_object('state', r.state, 'repeat', true, 'attempt', r.attempt, 'replyId', r.reply_id, 'cursor', t.change_seq, 'reply', case when r.state = 'done' and m.id is not null then public.genius_message_json(m) end);
  end if;
  s := t.last_seq; c := t.change_seq;
  insert into public.genius_turn_requests (workspace_id, actor_id, thread_id, request_id, input_hash, message_id, reply_id) values (p_workspace, uid, p_thread, p_request, p_hash, p_message ->> 'id', p_reply_id);
  -- the page may have saved the message itself a moment earlier
  if not exists (select 1 from public.genius_messages where workspace_id = p_workspace and thread_id = p_thread and id = p_message ->> 'id') then
    s := s + 1; c := c + 1;
    insert into public.genius_messages (workspace_id, thread_id, id, seq, change_seq, actor_id, role, kind, turn_id, payload, body) values (p_workspace, p_thread, p_message ->> 'id', s, c, uid, 'user', 'user', p_request, p_message, left(coalesce(p_message ->> 'text', ''), 40000));
  end if;
  -- the activity line and the answer get their places now, so they stay in order whoever saves them first
  if p_rail_id is not null and not exists (select 1 from public.genius_messages where workspace_id = p_workspace and thread_id = p_thread and id = p_rail_id) then
    s := s + 1; c := c + 1;
    insert into public.genius_messages (workspace_id, thread_id, id, seq, change_seq, actor_id, role, kind, turn_id, payload, state) values (p_workspace, p_thread, p_rail_id, s, c, uid, 'card', 'steps', p_request, jsonb_build_object('id', p_rail_id, 'kind', 'steps', 'steps', '[]'::jsonb, 'running', false), 'pending');
  end if;
  if not exists (select 1 from public.genius_messages where workspace_id = p_workspace and thread_id = p_thread and id = p_reply_id) then
    s := s + 1; c := c + 1;
    insert into public.genius_messages (workspace_id, thread_id, id, seq, change_seq, actor_id, role, kind, turn_id, payload, state) values (p_workspace, p_thread, p_reply_id, s, c, uid, 'assistant', 'assistant', p_request, jsonb_build_object('id', p_reply_id, 'kind', 'assistant', 'text', ''), 'pending');
  end if;
  update public.genius_threads set last_seq = s, change_seq = c, updated_at = now(), last_activity_at = now(), status = 'active', title = case when title = '' then left(coalesce(p_title, ''), 200) else title end where workspace_id = p_workspace and id = p_thread;
  return jsonb_build_object('state', 'pending', 'repeat', false, 'attempt', 1, 'replyId', p_reply_id, 'cursor', c);
end;
$$;

/** the turn ended: its answer (whole, or the part that was written) and its outcome are stored together. A finished turn is never changed again */
create or replace function public.genius_turn_finish(p_workspace text, p_thread text, p_request text, p_state text, p_item jsonb default null, p_error text default null)
returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare
  uid uuid := public.genius_thread_require(p_workspace, p_thread, 'editor');
  t public.genius_threads;
  r public.genius_turn_requests;
  m public.genius_messages;
  c bigint;
begin
  if p_state not in ('done', 'failed') then
    perform public.crm_raise('ZD422', 'validation_failed', jsonb_build_object('state', 'Unknown state'));
  end if;
  select * into t from public.genius_threads where workspace_id = p_workspace and id = p_thread for update;
  select * into r from public.genius_turn_requests where workspace_id = p_workspace and actor_id = uid and thread_id = p_thread and request_id = p_request for update;
  if t.id is null or r.request_id is null then
    perform public.crm_raise('ZD404', 'not_found', jsonb_build_object('entity', 'turn'));
  end if;
  if r.state = 'done' then
    return jsonb_build_object('state', 'done', 'repeat', true, 'cursor', t.change_seq);
  end if;
  c := t.change_seq;
  select * into m from public.genius_messages where workspace_id = p_workspace and thread_id = p_thread and id = r.reply_id;
  if p_item is not null and m.id is not null and m.deleted_at is null and m.state in ('pending', 'partial', 'failed') then
    c := c + 1;
    update public.genius_messages set payload = p_item || jsonb_build_object('id', r.reply_id), kind = coalesce(p_item ->> 'kind', 'assistant'), role = public.genius_role_of(coalesce(p_item ->> 'kind', 'assistant')), body = public.genius_body_of(p_item),
      state = case when p_state = 'done' then 'final' else 'partial' end, revision = revision + 1, change_seq = c, updated_at = now()
    where workspace_id = p_workspace and thread_id = p_thread and id = r.reply_id;
  elsif m.id is not null and m.deleted_at is null and m.state = 'pending' then
    c := c + 1;
    update public.genius_messages set state = 'failed', revision = revision + 1, change_seq = c, updated_at = now() where workspace_id = p_workspace and thread_id = p_thread and id = r.reply_id;
  end if;
  update public.genius_turn_requests set state = p_state, error_code = left(p_error, 80), updated_at = now() where workspace_id = p_workspace and actor_id = uid and thread_id = p_thread and request_id = p_request;
  update public.genius_threads set change_seq = c, updated_at = now(), last_activity_at = now() where workspace_id = p_workspace and id = p_thread;
  return jsonb_build_object('state', p_state, 'repeat', false, 'cursor', c, 'rev', (select revision from public.genius_messages where workspace_id = p_workspace and thread_id = p_thread and id = r.reply_id));
end;
$$;

create or replace function public.genius_turn_get(p_workspace text, p_thread text, p_request text)
returns jsonb language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  uid uuid := public.genius_thread_require(p_workspace, p_thread, 'viewer');
begin
  return (select jsonb_build_object('requestId', r.request_id, 'state', r.state, 'attempt', r.attempt, 'expired', r.state = 'pending' and r.lease_until < now(), 'messageId', r.message_id, 'replyId', r.reply_id, 'error', r.error_code)
    from public.genius_turn_requests r where r.workspace_id = p_workspace and r.thread_id = p_thread and r.actor_id = uid and r.request_id = p_request);
end;
$$;

/** what is open in the conversation. A writer that read an older version, or got less far than what is stored, changes nothing */
create or replace function public.genius_thread_state_put(p_workspace text, p_thread text, p_state jsonb, p_through bigint, p_version integer)
returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare
  t public.genius_threads;
  s public.genius_thread_state;
begin
  perform public.genius_thread_require(p_workspace, p_thread, 'editor');
  select * into t from public.genius_threads where workspace_id = p_workspace and id = p_thread for update;
  select * into s from public.genius_thread_state where workspace_id = p_workspace and thread_id = p_thread;
  if coalesce(p_through, -1) < 0 or p_through > t.last_seq then
    perform public.crm_raise('ZD422', 'validation_failed', jsonb_build_object('throughSeq', 'Not a message of this chat'));
  end if;
  if coalesce(s.version, 0) <> coalesce(p_version, 0) or p_through < coalesce(s.through_seq, 0) then
    perform public.crm_raise('ZD409', 'version_conflict', jsonb_build_object('entity', 'thread_state', 'currentVersion', coalesce(s.version, 0), 'throughSeq', coalesce(s.through_seq, 0)));
  end if;
  insert into public.genius_thread_state (workspace_id, thread_id, state, through_seq) values (p_workspace, p_thread, p_state, p_through)
  on conflict (workspace_id, thread_id) do update set state = excluded.state, through_seq = excluded.through_seq, version = genius_thread_state.version + 1, updated_at = now() returning * into s;
  return jsonb_build_object('version', s.version, 'throughSeq', s.through_seq);
end;
$$;

-- ---------------------------------------------------------------- managing
create or replace function public.genius_thread_update(p_workspace text, p_thread text, p_title text default null, p_status text default null)
returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare
  uid uuid := public.genius_thread_require(p_workspace, p_thread, 'owner');
  t public.genius_threads;
begin
  if p_status is not null and p_status not in ('active', 'archived') then
    perform public.crm_raise('ZD422', 'validation_failed', jsonb_build_object('status', 'Unknown status'));
  end if;
  update public.genius_threads set title = left(coalesce(p_title, title), 200), status = coalesce(p_status, status), updated_at = now() where workspace_id = p_workspace and id = p_thread returning * into t;
  return public.genius_thread_json(t, uid);
end;
$$;

/** shares a conversation with one member of the workspace (`p_role` null: stops sharing with them) */
create or replace function public.genius_thread_share(p_workspace text, p_thread text, p_user uuid, p_role text)
returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare
  uid uuid := public.genius_thread_require(p_workspace, p_thread, 'owner');
  t public.genius_threads;
begin
  if p_role is null then
    delete from public.genius_thread_members where workspace_id = p_workspace and thread_id = p_thread and user_id = p_user;
  else
    if p_role not in ('viewer', 'editor') or p_user = uid or not exists (select 1 from public.workspace_members where workspace_id = p_workspace and user_id = p_user and status = 'active') then
      perform public.crm_raise('ZD422', 'validation_failed', jsonb_build_object('user', 'Only another member of this workspace'));
    end if;
    insert into public.genius_thread_members (workspace_id, thread_id, user_id, role) values (p_workspace, p_thread, p_user, p_role) on conflict (workspace_id, thread_id, user_id) do update set role = excluded.role;
  end if;
  update public.genius_threads set access = case when exists (select 1 from public.genius_thread_members where workspace_id = p_workspace and thread_id = p_thread) then 'shared' else 'private' end, updated_at = now()
  where workspace_id = p_workspace and id = p_thread returning * into t;
  return public.genius_thread_json(t, uid);
end;
$$;

/** the names the AI memory uses for what was said in a workspace: its rows are one list per person and workspace, not per conversation */
create or replace function public.genius_purge_derived(p_user uuid, p_workspace text)
returns integer language plpgsql security definer set search_path = public, pg_temp as $$
declare
  n integer := 0;
  k integer;
begin
  if to_regclass('public.ai_conversations') is null then
    return 0;
  end if;
  delete from public.ai_conversations where tenant_id = p_user and user_id = p_user and conversation_ref in ('geni:' || p_workspace || ':main', 'studio:' || p_workspace); get diagnostics k = row_count; n := n + k;
  delete from public.ai_summaries where tenant_id = p_user and user_id = p_user and conversation_ref in ('geni:' || p_workspace || ':main', 'studio:' || p_workspace); get diagnostics k = row_count; n := n + k;
  delete from public.ai_qa_cache where tenant_id = p_user and user_id = p_user; get diagnostics k = row_count; n := n + k;
  return n;
end;
$$;

/**
 * Deletes a conversation: its messages, state and requests are gone when this returns, together with the search copies and summaries the AI
 * memory made of that workspace's chats. Facts the AI learned are kept; they are erased by "forget". Only the id and the time are remembered.
 */
create or replace function public.genius_thread_delete(p_workspace text, p_thread text)
returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare
  uid uuid;
  n integer;
begin
  if exists (select 1 from public.genius_tombstones where user_id = auth.uid() and kind = 'thread' and ref = p_workspace || '/' || p_thread) then
    return jsonb_build_object('deleted', true, 'repeat', true);
  end if;
  uid := public.genius_thread_require(p_workspace, p_thread, 'owner');
  insert into public.genius_tombstones (user_id, kind, ref) values (uid, 'thread', p_workspace || '/' || p_thread), (uid, 'memory', 'ws:' || p_workspace)
  on conflict (user_id, kind, ref) do update set deleted_at = now();
  select count(*) into n from public.genius_messages where workspace_id = p_workspace and thread_id = p_thread;
  -- the old single-document copy of an imported chat goes too, or the next import would bring it back
  if exists (select 1 from public.genius_threads where workspace_id = p_workspace and id = p_thread and source = 'legacy') then
    delete from public.crm_objects where workspace_id = p_workspace and kind = 'studio' and id = public.crm_private_chat_id(uid) and created_by = uid;
  end if;
  delete from public.genius_threads where workspace_id = p_workspace and id = p_thread;
  return jsonb_build_object('deleted', true, 'messages', n, 'derived', public.genius_purge_derived(uid, p_workspace));
end;
$$;

/** every message of the person's own conversations in a workspace, page by page (oldest conversation first) */
create or replace function public.genius_export_page(p_workspace text, p_after_thread text default null, p_after_seq bigint default 0, p_limit integer default 500)
returns jsonb language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  uid uuid := public.crm_require_permission(p_workspace, 'workspace.read');
  n integer := least(greatest(coalesce(p_limit, 500), 1), 500);
  items jsonb;
begin
  select coalesce(jsonb_agg(jsonb_build_object('threadId', x.thread_id, 'title', x.title, 'id', x.id, 'seq', x.seq, 'role', x.role, 'kind', x.kind, 'state', x.state, 'at', x.created_at, 'item', x.payload) order by x.thread_id collate "C", x.seq), '[]'::jsonb) into items from (
    select m.*, t.title from public.genius_messages m join public.genius_threads t on t.workspace_id = m.workspace_id and t.id = m.thread_id
    where m.workspace_id = p_workspace and t.owner_id = uid and m.deleted_at is null and (p_after_thread is null or (m.thread_id collate "C", m.seq) > (p_after_thread collate "C", coalesce(p_after_seq, 0)))
    order by m.thread_id collate "C", m.seq limit n) x;
  return jsonb_build_object('messages', items, 'next', case when jsonb_array_length(items) = n then jsonb_build_object('thread', items -> -1 ->> 'threadId', 'seq', (items -> -1 ->> 'seq')::bigint) end);
end;
$$;

-- ---------------------------------------------------------------- the chat saved before this migration
/**
 * Turns the person's own old chat document into a conversation, once. The owner is proven twice (the id is made from the user id, and that
 * user created the row). Order is kept, a document that was already full is marked incomplete, and the old row is left as it is.
 */
create or replace function public.genius_import_legacy(p_workspace text)
returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare
  uid uuid := public.crm_require_permission(p_workspace, 'workspace.read');
  o public.crm_objects;
  tid text := 'legacy_' || left(encode(sha256(convert_to(p_workspace || '/' || uid::text, 'UTF8')), 'hex'), 24);
  it jsonb;
  n integer := 0;
  skipped integer := 0;
  title text;
begin
  perform pg_advisory_xact_lock(hashtextextended('genius_import:' || tid, 0));
  if exists (select 1 from public.genius_threads where workspace_id = p_workspace and owner_id = uid and legacy_key = 'crm_objects') or exists (select 1 from public.genius_tombstones where user_id = uid and kind = 'thread' and ref = p_workspace || '/' || tid) then
    return jsonb_build_object('imported', 0, 'repeat', true, 'threadId', tid);
  end if;
  select * into o from public.crm_objects where workspace_id = p_workspace and kind = 'studio' and id = public.crm_private_chat_id(uid) and created_by = uid and deleted_at is null;
  if not found or jsonb_typeof(o.doc -> 'items') is distinct from 'array' or jsonb_array_length(o.doc -> 'items') = 0 then
    return jsonb_build_object('imported', 0, 'repeat', false, 'threadId', null);
  end if;
  select left(x ->> 'text', 80) into title from jsonb_array_elements(o.doc -> 'items') x where x ->> 'kind' = 'user' limit 1;
  insert into public.genius_threads (workspace_id, id, owner_id, title, source, legacy_key, incomplete, created_at, last_activity_at)
  values (p_workspace, tid, uid, coalesce(title, 'Earlier chat'), 'legacy', 'crm_objects', jsonb_array_length(o.doc -> 'items') >= 80, o.created_at, o.updated_at);
  for it in select * from jsonb_array_elements(o.doc -> 'items') loop
    if jsonb_typeof(it) <> 'object' or coalesce(it ->> 'id', '') !~ '^[A-Za-z0-9_-]{1,80}$' or coalesce(it ->> 'kind', '') !~ '^[A-Za-z]{2,30}$' or octet_length(it::text) > 600000 then
      skipped := skipped + 1;
      continue;
    end if;
    n := n + 1;
    insert into public.genius_messages (workspace_id, thread_id, id, seq, change_seq, actor_id, role, kind, payload, body, created_at)
    values (p_workspace, tid, it ->> 'id', n, n, uid, public.genius_role_of(it ->> 'kind'), it ->> 'kind', it, public.genius_body_of(it), o.updated_at) on conflict do nothing;
  end loop;
  update public.genius_threads set last_seq = n, change_seq = n, incomplete = incomplete or skipped > 0 where workspace_id = p_workspace and id = tid;
  if jsonb_typeof(o.doc -> 'open') = 'object' then
    insert into public.genius_thread_state (workspace_id, thread_id, state, through_seq) values (p_workspace, tid, jsonb_build_object('open', o.doc -> 'open'), n);
  end if;
  return jsonb_build_object('imported', n, 'skipped', skipped, 'repeat', false, 'threadId', tid);
end;
$$;

/**
 * For going back to an app build without conversations: writes the newest messages of every person's most recent conversation into the old
 * document. Database owner only; run it once right before the older build goes live (see docs/memory-continuity.md). Nothing is deleted here.
 */
create or replace function public.genius_project_to_legacy()
returns integer language plpgsql security definer set search_path = public, pg_temp as $$
declare
  t record;
  items jsonb;
  n integer := 0;
begin
  for t in select distinct on (workspace_id, owner_id) * from public.genius_threads where status = 'active' order by workspace_id, owner_id, last_activity_at desc loop
    select jsonb_agg(x.payload order by x.seq) into items from (
      select y.payload, y.seq from (
        select m.payload, m.seq, sum(octet_length(m.payload::text) + 2) over (order by m.seq desc) as size from public.genius_messages m
        where m.workspace_id = t.workspace_id and m.thread_id = t.id and m.deleted_at is null and m.state <> 'pending' order by m.seq desc limit 80) y where y.size < 850000) x;
    continue when items is null;
    insert into public.crm_objects (workspace_id, kind, id, name, doc, created_by, updated_by) values (t.workspace_id, 'studio', public.crm_private_chat_id(t.owner_id), 'Genius chat', jsonb_build_object('v', 1, 'savedAt', now(), 'items', items), t.owner_id, t.owner_id)
    on conflict (workspace_id, kind, id) do update set doc = excluded.doc, version = crm_objects.version + 1, created_by = excluded.created_by, updated_at = now(), deleted_at = null;
    n := n + 1;
  end loop;
  return n;
end;
$$;

-- ---------------------------------------------------------------- memory: off, and forgotten means forgotten
create or replace function public.genius_memory_prefs_get()
returns jsonb language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  uid uuid := public.crm_require_user();
begin
  return jsonb_build_object('memoryOff', coalesce((select memory_off from public.genius_memory_prefs where user_id = uid), false));
end;
$$;
create or replace function public.genius_memory_prefs_set(p_off boolean)
returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare
  uid uuid := public.crm_require_user();
begin
  insert into public.genius_memory_prefs (user_id, memory_off) values (uid, coalesce(p_off, false)) on conflict (user_id) do update set memory_off = excluded.memory_off, updated_at = now();
  return jsonb_build_object('memoryOff', coalesce(p_off, false));
end;
$$;

/**
 * The last check before anything enters the AI memory, whichever job writes it: nothing personal while memory is off, and nothing from a job
 * that began before the person deleted or forgot it. A job says when it began in provenance.startedAt; one that does not is held back for a minute.
 */
create or replace function public.genius_memory_gate()
returns trigger language plpgsql security definer set search_path = public, pg_temp as $$
declare
  began timestamptz;
  said_in text := to_jsonb(new) ->> 'conversation_ref';
  cut timestamptz;
begin
  if exists (select 1 from public.genius_memory_prefs where user_id = new.user_id and memory_off) then
    return null;
  end if;
  select max(d.deleted_at) into cut from public.genius_tombstones d where d.user_id = new.user_id and d.kind = 'memory' and (d.ref = 'all' or d.ref = 'ws:' || split_part(coalesce(said_in, ''), ':', 2));
  if cut is not null then
    began := public.crm_ts(new.provenance ->> 'startedAt', null);
    if (began is not null and began <= cut) or (began is null and cut > now() - interval '1 minute') then
      return null;
    end if;
  end if;
  return new;
end;
$$;
do $$
declare t text;
begin
  foreach t in array array['ai_conversations', 'ai_summaries', 'ai_facts', 'ai_qa_cache', 'ai_knowledge'] loop
    if to_regclass('public.' || t) is not null then
      execute format('drop trigger if exists genius_memory_gate on public.%I', t);
      execute format('create trigger genius_memory_gate before insert on public.%I for each row execute function public.genius_memory_gate()', t);
    end if;
  end loop;
end $$;

/** "forget" leaves its time behind, so work that was already running cannot put anything back */
create or replace function public.genius_mark_forgotten(p_tenant uuid, p_user uuid)
returns void language sql security definer set search_path = public, pg_temp as $$
  insert into public.genius_tombstones (user_id, kind, ref) values (p_user, 'memory', 'all') on conflict (user_id, kind, ref) do update set deleted_at = now();
$$;

do $$
declare f record;
begin
  for f in select p.oid::regprocedure as sig, p.proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.proname in ('genius_thread_role', 'genius_thread_require', 'genius_thread_json', 'genius_message_json', 'genius_role_of', 'genius_state_of', 'genius_body_of', 'genius_thread_open_for_write', 'genius_threads_list', 'genius_thread_page', 'genius_thread_open', 'genius_thread_changes', 'genius_messages_search', 'genius_thread_sync', 'genius_turn_accept', 'genius_turn_finish', 'genius_turn_get', 'genius_thread_state_put', 'genius_thread_update', 'genius_thread_share', 'genius_purge_derived', 'genius_thread_delete', 'genius_export_page', 'genius_import_legacy', 'genius_project_to_legacy', 'genius_memory_prefs_get', 'genius_memory_prefs_set', 'genius_memory_gate', 'genius_mark_forgotten') loop
    execute format('revoke all on function %s from public, anon, authenticated', f.sig);
    if f.proname in ('genius_threads_list', 'genius_thread_page', 'genius_thread_open', 'genius_thread_changes', 'genius_messages_search', 'genius_thread_sync', 'genius_turn_accept', 'genius_turn_finish', 'genius_turn_get', 'genius_thread_state_put', 'genius_thread_update', 'genius_thread_share', 'genius_thread_delete', 'genius_export_page', 'genius_import_legacy', 'genius_memory_prefs_get', 'genius_memory_prefs_set') then
      execute format('grant execute on function %s to authenticated', f.sig);
    end if;
    if f.proname = 'genius_mark_forgotten' then
      execute format('grant execute on function %s to service_role', f.sig);
    end if;
  end loop;
end $$;
grant select on public.genius_memory_prefs to service_role;
