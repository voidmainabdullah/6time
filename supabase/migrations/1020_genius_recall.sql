-- Zedue 1020: what a person can do with what Genius remembers, and finding things again.
--
--   genius_schema_status      which of the chat updates this database really has
--   genius_search             search in messages, page by page, with the piece of text that matched
--   genius_export_manifest    what a complete export has to contain, fixed at one moment
--   genius_fact_forget/_correct, genius_forget_all   one fact, and everything (server only: the AI memory is written by the server)
--   genius_pref_set, genius_prefs                    dated preferences ("from 1 March use USD") in the MemStrata ledger, per person
--
-- The memory gate of 1010 also covers changes to existing rows now, so a summary that is being rewritten obeys Memory Off and "forget" too.
-- Additive and idempotent. Requires 0300, 0850, 1000 and 1010. Rollback: supabase/rollback/1020_genius_recall.down.sql

create or replace function public.genius_schema_status()
returns jsonb language sql stable security definer set search_path = public, pg_temp as $$
  select jsonb_build_object(
    'privacy', to_regprocedure('public.crm_private_chat_id(uuid)') is not null
      and exists (select 1 from pg_trigger where tgrelid = 'public.crm_objects'::regclass and tgname = 'crm_objects_private_chat_guard' and tgenabled <> 'D')
      and exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'crm_objects' and policyname = 'crm_objects_select' and qual like '%crm_object_visible%')
      and exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'crm_change_feed' and policyname = 'crm_change_feed_select' and qual like '%crm_is_private_chat%'),
    'threads', to_regclass('public.genius_messages') is not null and to_regprocedure('public.genius_thread_open(text, text, integer)') is not null,
    'version', 1020);
$$;

-- ---------------------------------------------------------------- finding what was said
/**
 * Newest first. Every word has to be there, the last ones may be unfinished ("onboard" finds "onboarding"). The next page starts after the last
 * hit (its time, conversation and number), so equal times are neither skipped nor shown twice.
 */
create or replace function public.genius_search(p_workspace text, p_query text, p_before timestamptz default null, p_before_thread text default null, p_before_seq bigint default null, p_limit integer default 20)
returns jsonb language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  uid uuid := public.crm_require_permission(p_workspace, 'workspace.read');
  words text[] := (select array_agg(lexeme order by positions[1]) from unnest(to_tsvector('simple', left(coalesce(p_query, ''), 200))));
  tsq tsquery;
begin
  if coalesce(array_length(words, 1), 0) = 0 then
    return '[]'::jsonb;
  end if;
  tsq := to_tsquery('simple', (select string_agg(quote_literal(w) || ':*', ' & ') from unnest(words) w));
  return coalesce((select jsonb_agg(jsonb_build_object('threadId', x.thread_id, 'title', x.title, 'status', x.status, 'id', x.id, 'seq', x.seq, 'role', x.role, 'at', x.created_at,
      'text', case when x.hit > 60 then '…' else '' end || substr(x.body, greatest(x.hit - 60, 1), 200) || case when length(x.body) > greatest(x.hit - 60, 1) + 199 then '…' else '' end)
      order by x.created_at desc, x.thread_id collate "C" desc, x.seq desc) from (
    select m.thread_id, t.title, t.status, m.id, m.seq, m.role, m.created_at, m.body, position(words[1] in lower(m.body)) as hit from public.genius_messages m
    join public.genius_threads t on t.workspace_id = m.workspace_id and t.id = m.thread_id
    where m.workspace_id = p_workspace and public.genius_thread_role(m.workspace_id, m.thread_id, uid) is not null and m.deleted_at is null and m.role <> 'card' and m.fts @@ tsq
      and (p_before is null or (m.created_at, m.thread_id collate "C", m.seq) < (p_before, coalesce(p_before_thread, '') collate "C", coalesce(p_before_seq, 0)))
    order by m.created_at desc, m.thread_id collate "C" desc, m.seq desc limit least(greatest(coalesce(p_limit, 20), 1), 50)) x), '[]'::jsonb);
end;
$$;

/**
 * What the export of the person's own conversations has to contain. A message gets its number while its conversation is locked, so "up to
 * lastSeq" is the same set of messages however long reading them takes; what is written later is not part of this export.
 */
create or replace function public.genius_export_manifest(p_workspace text)
returns jsonb language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  uid uuid := public.crm_require_permission(p_workspace, 'workspace.read');
begin
  return (select jsonb_build_object('at', now(), 'workspaceId', p_workspace, 'threads', coalesce(jsonb_agg(jsonb_build_object('id', t.id, 'title', t.title, 'status', t.status, 'lastSeq', t.last_seq, 'createdAt', t.created_at,
      'incomplete', t.incomplete, 'messages', (select count(*) from public.genius_messages m where m.workspace_id = t.workspace_id and m.thread_id = t.id and m.deleted_at is null)) order by t.id collate "C"), '[]'::jsonb))
    from public.genius_threads t where t.workspace_id = p_workspace and t.owner_id = uid);
end;
$$;

-- ---------------------------------------------------------------- the gate in front of the AI memory
create or replace function public.genius_memory_gate()
returns trigger language plpgsql security definer set search_path = public, pg_temp as $$
declare
  n jsonb := to_jsonb(new);
  began timestamptz := public.crm_ts(new.provenance ->> 'startedAt', null);
  cut timestamptz;
begin
  if tg_op = 'UPDATE' then
    -- taking something away, and the person's own correction, always go through
    if (n ->> 'deleted_at' is not null and to_jsonb(old) ->> 'deleted_at' is null) or (n ->> 'source' = 'user_edit' and n ->> 'text' is distinct from to_jsonb(old) ->> 'text') then
      return new;
    end if;
    -- a job that began before the person corrected a fact does not know the correction
    if n ->> 'source' is distinct from 'user_edit' and to_jsonb(old) ->> 'source' = 'user_edit' and began is not null and began <= old.updated_at then
      return null;
    end if;
  end if;
  if exists (select 1 from public.genius_memory_prefs where user_id = new.user_id and memory_off) then
    return null;
  end if;
  select max(d.deleted_at) into cut from public.genius_tombstones d where d.user_id = new.user_id and d.kind = 'memory'
    and d.ref in ('all', 'ws:' || split_part(coalesce(n ->> 'conversation_ref', ''), ':', 2), 'fact:' || coalesce(n ->> 'kind', '') || ':' || coalesce(n ->> 'key', ''));
  if cut is not null and ((began is not null and began <= cut) or (began is null and cut > now() - interval '1 minute')) then
    return null;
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
      execute format('create trigger genius_memory_gate before insert or update on public.%I for each row execute function public.genius_memory_gate()', t);
    end if;
  end loop;
end $$;

/** the log of how a turn went (time, model, outcome) is kept with memory off as well, without the words */
create or replace function public.genius_audit_words()
returns trigger language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if new.query is not null and exists (select 1 from public.genius_memory_prefs where user_id = new.user_id and memory_off) then
    new.query := null;
  end if;
  return new;
end;
$$;
drop trigger if exists genius_audit_words on public.ai_audit_log;
create trigger genius_audit_words before insert on public.ai_audit_log for each row execute function public.genius_audit_words();

/** the copies the AI memory made of the words a fact came from: the search copy of the message, summaries that may repeat it, cached answers */
create or replace function public.genius_purge_fact(p_user uuid, f public.ai_facts)
returns integer language plpgsql security definer set search_path = public, pg_temp as $$
declare n integer := 0; k integer;
begin
  delete from public.ai_conversations c where c.tenant_id = p_user and c.user_id = p_user and (c.id::text = f.provenance ->> 'turn' or position(lower(f.text) in lower(c.content)) > 0); get diagnostics k = row_count; n := n + k;
  delete from public.ai_summaries s where s.tenant_id = p_user and s.user_id = p_user and (s.conversation_ref = f.provenance ->> 'conversation' or position(lower(f.text) in lower(s.summary)) > 0); get diagnostics k = row_count; n := n + k;
  delete from public.ai_qa_cache q where q.tenant_id = p_user and q.user_id = p_user; get diagnostics k = row_count; n := n + k;
  return n;
end;
$$;

/** forgets one fact. The message it came from stays in its chat; deleting that is a separate decision */
create or replace function public.genius_fact_forget(p_tenant uuid, p_user uuid, p_id uuid)
returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare f public.ai_facts; n integer;
begin
  select * into f from public.ai_facts where id = p_id and tenant_id = p_tenant and user_id = p_user for update;
  if not found then
    return jsonb_build_object('found', false);
  end if;
  insert into public.genius_tombstones (user_id, kind, ref) values (p_user, 'memory', 'fact:' || f.kind || ':' || f.key) on conflict (user_id, kind, ref) do update set deleted_at = now();
  n := public.genius_purge_fact(p_user, f);
  delete from public.ai_facts where tenant_id = p_tenant and user_id = p_user and kind = f.kind and key = f.key;
  return jsonb_build_object('found', true, 'derived', n);
end;
$$;

/** the person's own words replace a fact; a job that is still running from before cannot put the old ones back */
create or replace function public.genius_fact_correct(p_tenant uuid, p_user uuid, p_id uuid, p_text text)
returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare f public.ai_facts;
begin
  select * into f from public.ai_facts where id = p_id and tenant_id = p_tenant and user_id = p_user and deleted_at is null for update;
  if not found then
    return jsonb_build_object('found', false);
  end if;
  if f.text is distinct from p_text then
    insert into public.genius_tombstones (user_id, kind, ref) values (p_user, 'memory', 'fact:' || f.kind || ':' || f.key) on conflict (user_id, kind, ref) do update set deleted_at = now();
    perform public.genius_purge_fact(p_user, f);
    update public.ai_facts set text = p_text, version = version + 1, source = 'user_edit', confidence = 1, embedding = null, provenance = jsonb_build_object('previous_version', f.version, 'startedAt', now()) where id = f.id returning * into f;
  end if;
  return jsonb_build_object('found', true, 'version', f.version);
end;
$$;

-- ---------------------------------------------------------------- dated preferences of one person, in the MemStrata ledger
-- the ledger never loses a row, except what a person said about themselves when they ask to be forgotten
create or replace function public.memstrata_guard()
returns trigger language plpgsql set search_path = public as $$
begin
  if tg_op = 'DELETE' then
    if old.subject like 'member:%' and current_setting('genius.forgetting', true) = 'yes' then
      return old;
    end if;
    raise exception 'memstrata_facts is append-only';
  end if;
  if old.recorded_to is not null
     or new.recorded_to is null
     or (to_jsonb(new) - 'recorded_to') is distinct from (to_jsonb(old) - 'recorded_to') then
    raise exception 'memstrata_facts is append-only: a row may only have its transaction time closed, once';
  end if;
  return new;
end;
$$;

/** what is believed now, for every period: [{key, value, from, to}] in order of time. Nothing while memory is off */
create or replace function public.genius_prefs(p_workspace text)
returns jsonb language plpgsql stable security definer set search_path = public, pg_temp as $$
declare uid uuid := public.crm_require_permission(p_workspace, 'workspace.read');
begin
  if exists (select 1 from public.genius_memory_prefs where user_id = uid and memory_off) then
    return '[]'::jsonb;
  end if;
  return (select coalesce(jsonb_agg(jsonb_build_object('key', f.predicate, 'value', f.value, 'from', f.valid_from, 'to', f.valid_to, 'source', f.source_ref) order by f.predicate, f.valid_from), '[]'::jsonb)
    from public.memstrata_facts f where f.workspace_id = p_workspace and f.subject = 'member:' || uid::text and f.recorded_to is null);
end;
$$;

/**
 * `p_from`: from then on (null: from now). `p_wrong`: that value was never right, so the new one holds for all the time the wrong one did; without a
 * new value the one that came after it is used, and with none of those the wrong one is simply taken back. Saying the same twice changes nothing.
 */
create or replace function public.genius_pref_set(p_workspace text, p_key text, p_value text default null, p_from timestamptz default null, p_wrong text default null, p_source text default null)
returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare
  uid uuid := public.crm_require_permission(p_workspace, 'workspace.read');
  who text := 'member:' || uid::text;
  first_wrong timestamptz;
  after_wrong public.memstrata_facts;
  r record;
begin
  if p_key !~ '^[a-z_]{2,40}$' or octet_length(coalesce(p_value, '')) > 400 then
    perform public.crm_raise('ZD422', 'validation_failed', jsonb_build_object('preference', 'Invalid'));
  end if;
  if exists (select 1 from public.genius_memory_prefs where user_id = uid and memory_off) then
    return jsonb_build_object('saved', false, 'memoryOff', true);
  end if;
  -- the first thing said about it holds for the time before as well: nothing says otherwise
  if p_from is null and not exists (select 1 from public.memstrata_facts where workspace_id = p_workspace and subject = who and predicate = p_key and recorded_to is null) then
    p_from := '2000-01-01T00:00:00Z';
  end if;
  if p_wrong is null then
    if p_value is null then
      return jsonb_build_object('saved', false);
    end if;
    perform public.memstrata_assert(p_workspace, who, p_key, to_jsonb(p_value), 'preference', p_from, 'user', p_source, uid::text, 1);
    return jsonb_build_object('saved', true, 'prefs', public.genius_prefs(p_workspace));
  end if;
  select min(valid_from) into first_wrong from public.memstrata_facts where workspace_id = p_workspace and subject = who and predicate = p_key and recorded_to is null and value = to_jsonb(p_wrong);
  if first_wrong is null then
    if p_value is null then
      return jsonb_build_object('saved', false);
    end if;
    perform public.memstrata_assert(p_workspace, who, p_key, to_jsonb(p_value), 'preference', p_from, 'user', p_source, uid::text, 1);
    return jsonb_build_object('saved', true, 'prefs', public.genius_prefs(p_workspace));
  end if;
  if p_value is null then
    select * into after_wrong from public.memstrata_facts where workspace_id = p_workspace and subject = who and predicate = p_key and recorded_to is null and value <> to_jsonb(p_wrong) and valid_from > first_wrong order by valid_from limit 1;
    if after_wrong.id is null then
      perform public.memstrata_retract(p_workspace, who, p_key, first_wrong, 'user', p_source, uid::text);
      return jsonb_build_object('saved', true, 'prefs', public.genius_prefs(p_workspace));
    end if;
  end if;
  perform public.memstrata_assert(p_workspace, who, p_key, coalesce(to_jsonb(p_value), after_wrong.value), 'preference', first_wrong, 'user', p_source, uid::text, 1);
  return jsonb_build_object('saved', true, 'prefs', public.genius_prefs(p_workspace));
end;
$$;

/** one dated preference of the person, with its whole past here. Possible while memory is off as well */
create or replace function public.genius_pref_forget(p_workspace text, p_key text)
returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare uid uuid := public.crm_require_permission(p_workspace, 'workspace.read'); n integer;
begin
  perform set_config('genius.forgetting', 'yes', true);
  delete from public.memstrata_facts where workspace_id = p_workspace and subject = 'member:' || uid::text and predicate = p_key; get diagnostics n = row_count;
  perform set_config('genius.forgetting', '', true);
  return jsonb_build_object('forgotten', n);
end;
$$;

/** asked before a turn uses the memory: is it off, and since when are copies kept in a server's working memory out of date */
create or replace function public.genius_memory_state(p_tenant uuid, p_user uuid)
returns jsonb language sql stable security definer set search_path = public, pg_temp as $$
  select jsonb_build_object('off', exists (select 1 from public.genius_memory_prefs where user_id = p_user and memory_off),
    'changedAt', (select max(deleted_at) from public.genius_tombstones where user_id = p_user and kind = 'memory'));
$$;

/** "Forget everything": the time first, so nothing that is still running can write behind it, then every place, all or nothing */
create or replace function public.genius_forget_all(p_tenant uuid, p_user uuid)
returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare out jsonb; n integer;
begin
  perform public.genius_mark_forgotten(p_tenant, p_user);
  out := public.ai_forget(p_tenant, p_user);
  perform set_config('genius.forgetting', 'yes', true);
  delete from public.memstrata_facts where subject = 'member:' || p_user::text; get diagnostics n = row_count;
  perform set_config('genius.forgetting', '', true);
  return out || jsonb_build_object('preferences', n);
end;
$$;

do $$
declare f record;
begin
  for f in select p.oid::regprocedure as sig, p.proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.proname in ('genius_schema_status', 'genius_search', 'genius_export_manifest', 'genius_memory_gate', 'genius_purge_fact', 'genius_fact_forget', 'genius_fact_correct', 'genius_prefs', 'genius_pref_set', 'genius_forget_all', 'genius_memory_state', 'genius_pref_forget', 'genius_audit_words') loop
    execute format('revoke all on function %s from public, anon, authenticated', f.sig);
    if f.proname in ('genius_schema_status', 'genius_search', 'genius_export_manifest', 'genius_prefs', 'genius_pref_set', 'genius_pref_forget') then
      execute format('grant execute on function %s to authenticated', f.sig);
    end if;
    if f.proname in ('genius_fact_forget', 'genius_fact_correct', 'genius_forget_all', 'genius_memory_state') then
      execute format('grant execute on function %s to service_role', f.sig);
    end if;
  end loop;
end $$;
