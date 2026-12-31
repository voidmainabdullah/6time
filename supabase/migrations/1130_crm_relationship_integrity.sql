-- Prevent new contradictory relationship edges and destructive retargeting of populated fields.
-- No backfill or deletion of existing CRM data. The original record-write RPC remains the entry point.
begin;
create or replace function public.crm_relationship_edge_guard()
returns trigger language plpgsql security definer set search_path=public,pg_temp as $$
declare f public.crm_fields; card text; target text;
begin
  -- Coordinate definition changes and edge inserts using the exact same field lock.
  perform pg_advisory_xact_lock(hashtextextended(jsonb_build_array(new.workspace_id,new.from_module_id,new.field_id)::text,0));
  select * into f from public.crm_fields where workspace_id=new.workspace_id and module_id=new.from_module_id and id=new.field_id and deleted_at is null;
  if not found or f.type<>'relationship' then
    perform public.crm_raise('ZD422','validation_failed',jsonb_build_object(new.field_id,'The relationship field no longer exists.'));
  end if;
  card:=coalesce(f.config#>>'{relation,cardinality}','many-to-one');
  target:=nullif(f.config#>>'{relation,moduleId}','');
  -- Legacy definitions without an explicit target retain their existing import compatibility.
  -- New Genius plans require an exact target and one of the four recognized cardinalities.
  if target is not null and target<>new.to_module_id then
    perform public.crm_raise('ZD422','validation_failed',jsonb_build_object(new.field_id,'The record belongs to a different linked object.'));
  end if;
  if card not in ('one-to-one','many-to-one','one-to-many','many-to-many') then
    perform public.crm_raise('ZD422','validation_failed',jsonb_build_object(new.field_id,'Invalid relationship cardinality.'));
  end if;
  if card in ('one-to-one','many-to-one') and exists (
    select 1 from public.crm_relationships r where r.workspace_id=new.workspace_id and r.from_module_id=new.from_module_id
      and r.field_id=new.field_id and r.from_record_id=new.from_record_id and r.to_record_id<>new.to_record_id
  ) then
    perform public.crm_raise('ZD422','validation_failed',jsonb_build_object(new.field_id,'This field can link to only one record.'));
  end if;
  if card in ('one-to-one','one-to-many') and exists (
    select 1 from public.crm_relationships r
    where r.workspace_id=new.workspace_id and r.from_module_id=new.from_module_id and r.field_id=new.field_id and r.to_record_id=new.to_record_id
      and r.from_record_id<>new.from_record_id
  ) then
    perform public.crm_raise('ZD422','validation_failed',jsonb_build_object(new.field_id,'This record is already linked from another record.'));
  end if;
  return new;
end $$;
create trigger crm_relationship_edge_guard before insert or update on public.crm_relationships
for each row execute function public.crm_relationship_edge_guard();

create or replace function public.crm_relationship_definition_guard()
returns trigger language plpgsql security definer set search_path=public,pg_temp as $$
begin
  if old.type='relationship' and old.deleted_at is null and new.deleted_at is null and
    (new.type is distinct from old.type or new.config#>>'{relation,moduleId}' is distinct from old.config#>>'{relation,moduleId}'
    or coalesce(new.config#>>'{relation,cardinality}','many-to-one') is distinct from coalesce(old.config#>>'{relation,cardinality}','many-to-one')) then
    perform pg_advisory_xact_lock(hashtextextended(jsonb_build_array(old.workspace_id,old.module_id,old.id)::text,0));
    if exists(select 1 from public.crm_records r where r.workspace_id=old.workspace_id and r.module_id=old.module_id and not public.crm_is_empty(r.data->old.id))
       or exists(select 1 from public.crm_relationships r where r.workspace_id=old.workspace_id and r.from_module_id=old.module_id and r.field_id=old.id) then
      perform public.crm_raise('ZD409','relationship_in_use',jsonb_build_object(old.id,'Clear or migrate existing linked values before changing the relationship target or cardinality.'));
    end if;
  end if;
  return new;
end $$;
create trigger crm_relationship_definition_guard before update on public.crm_fields
for each row execute function public.crm_relationship_definition_guard();

revoke all on function public.crm_relationship_edge_guard(),public.crm_relationship_definition_guard() from public,anon,authenticated;
commit;
