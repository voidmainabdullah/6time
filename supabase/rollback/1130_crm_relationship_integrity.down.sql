begin;
drop trigger if exists crm_relationship_edge_guard on public.crm_relationships;
drop trigger if exists crm_relationship_definition_guard on public.crm_fields;
drop function if exists public.crm_relationship_edge_guard();
drop function if exists public.crm_relationship_definition_guard();
commit;
