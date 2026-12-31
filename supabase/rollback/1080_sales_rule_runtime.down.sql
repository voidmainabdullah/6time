-- Roll back application code first. Preserve immutable grant and effect records.
begin;
update public.genius_workflow_grants set status='revoked',revoked_at=now()
 where id in(select grant_id from public.genius_sales_runtime) and status in ('active','paused');
drop function if exists public.genius_sales_finish_deal(uuid,uuid,text,text);
drop function if exists public.genius_sales_reserve(uuid,uuid,text,text,text,text,text,text);
drop function if exists public.genius_sales_release(uuid,uuid,text,integer);
drop function if exists public.genius_sales_decide(uuid,uuid,text,text,text,boolean);
drop function if exists public.genius_sales_store_poll(uuid,uuid,jsonb,bigint,bigint);
drop function if exists public.genius_sales_claim(text[],integer);
drop function if exists public.genius_sales_activate(text,text,jsonb,text,uuid,text,jsonb,timestamptz);
-- The three pilot tables remain private for historical reconciliation. Do not drop or recreate them without a reviewed migration.
commit;
