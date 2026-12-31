-- Disable MCP writes, wait for approvals to expire, preserve the receipt history, then revert the app first.
begin;
drop table if exists public.genius_mcp_receipts;
commit;
