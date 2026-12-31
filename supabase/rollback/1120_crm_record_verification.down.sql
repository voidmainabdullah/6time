-- Roll back only verification metadata. CRM records and their original values remain unchanged.
-- Stop verification workers and remove the corresponding application release first.
begin;
drop trigger if exists crm_verify_record_write on public.crm_records;
drop trigger if exists crm_verify_preference_cancel on public.crm_verification_preferences;
drop function if exists public.crm_verification_status(text,uuid,jsonb);
drop function if exists public.crm_verification_finish(bigint,uuid,jsonb);
drop function if exists public.crm_verification_current(bigint,uuid);
drop function if exists public.crm_verification_claim(int,bigint);
drop function if exists public.crm_verification_preference_cancel();
drop function if exists public.crm_verification_trigger();
drop function if exists public.crm_verification_enqueue(text,text,text,uuid,text,boolean);
drop function if exists public.crm_verification_input(text,text,text,uuid);
drop function if exists public.crm_verification_kind(public.crm_fields);
drop function if exists public.crm_verification_visible(text,text,text,text,uuid);
drop table if exists public.crm_verification_jobs;
drop table if exists public.crm_verification_preferences;
drop table if exists public.crm_verification_quota;
commit;
