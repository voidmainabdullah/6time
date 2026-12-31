-- Stop workers before rollback. Keep all effect receipts and new columns to prevent replay.
begin;
drop function if exists public.zedue_schedule_dispatch_due(integer);
drop function if exists public.genius_activate_workflow_rule(text,text,jsonb,text,uuid,text,jsonb,timestamptz);
drop function if exists public.genius_reserve_workflow_checked(text,text,uuid,text,text,text,text);
commit;
