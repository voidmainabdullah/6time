-- Keep older unresolved schema cards available without loading full chat history.
-- The chat's existing viewer check and the caller's own actor ID restrict recovery.
create index if not exists genius_messages_open_plan_idx on public.genius_messages(workspace_id,thread_id,actor_id,seq desc)
where deleted_at is null and kind='serverRun' and payload->>'lifecycle' in ('awaiting_approval','applying');
create or replace function public.genius_thread_open(p_workspace text, p_thread text default null, p_limit integer default 60)
returns jsonb language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  uid uuid := public.crm_require_permission(p_workspace, 'workspace.read');
  t public.genius_threads;
  recent jsonb;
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
  recent := public.genius_thread_page(p_workspace, t.id, null, p_limit);
  return jsonb_build_object('thread', public.genius_thread_json(t, uid), 'messages', recent,
    'pendingPlans', coalesce((select jsonb_agg(public.genius_message_json(x.m) order by (x.m).seq) from (
      select m from public.genius_messages m
      where m.workspace_id = p_workspace and m.thread_id = t.id and m.actor_id = uid
        and m.deleted_at is null and m.kind = 'serverRun' and m.payload->>'lifecycle' in ('awaiting_approval','applying')
        and m.seq < coalesce((recent->0->>'seq')::bigint, 0)
      order by m.seq desc limit 50) x), '[]'::jsonb),
    'state', (select jsonb_build_object('version', s.version, 'throughSeq', s.through_seq, 'state', s.state) from public.genius_thread_state s where s.workspace_id = p_workspace and s.thread_id = t.id),
    'turns', coalesce((select jsonb_agg(jsonb_build_object('requestId', r.request_id, 'messageId', r.message_id, 'replyId', r.reply_id, 'state', r.state, 'expired', r.lease_until < now()) order by r.created_at)
      from public.genius_turn_requests r where r.workspace_id = p_workspace and r.thread_id = t.id and r.actor_id = uid and r.state = 'pending'), '[]'::jsonb));
end;
$$;
