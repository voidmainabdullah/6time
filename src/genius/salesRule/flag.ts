/** default off: only workspaces named in SALES_RULE_WORKSPACES (comma list) can create or run these rules */
export const salesRuleEnabled = (env: { SALES_RULE_WORKSPACES?: string }, workspaceId: string) =>
  (env.SALES_RULE_WORKSPACES ?? '').split(',').map((s) => s.trim()).filter(Boolean).includes(workspaceId)
