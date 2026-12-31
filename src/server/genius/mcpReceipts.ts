import { adminClient } from '#/server/context'
import type { CrmCtx } from '#/server/crm/context'
import { ApiError } from '#/server/http'
import { fingerprint } from './composio'
export async function claimWrite(ctx: CrmCtx, workspaceId: string, toolkit: string, tool: string, approvalId?: string, binding?: {moduleId:string;recordId:string}, strictReceipt=false) {
  if (!approvalId) throw new ApiError(403, 'approval_required', 'Approve this external action in chat.')
  const key = await fingerprint(approvalId)
  const db = adminClient(ctx.config)
  const { error } = await db
    .from('genius_mcp_receipts')
    .insert({
      approval_digest: key,
      workspace_id: workspaceId,
      user_id: ctx.userId,
      toolkit,
      tool,
      state: 'dispatching',
      ...(binding?{module_id:binding.moduleId,record_id:binding.recordId}:{}),
    })
  if (error?.code === '23505')
    throw new ApiError(409, 'already_claimed', 'Already submitted. Check the connected app before retrying.')
  if (error) throw new ApiError(503, 'external_receipt_unavailable', binding?'Check migrations 1050 and 1090. Nothing was sent.':'Check migration 1050. Nothing was sent.')
  return async (state: 'accepted' | 'failed' | 'unknown') => {
    try {
      const update = db
        .from('genius_mcp_receipts')
        .update({ state, finished_at: new Date().toISOString() })
        .eq('approval_digest', key)
        .eq('state', 'dispatching')
      if(binding||strictReceipt) { const res=await update.select('approval_digest,state').maybeSingle(); if(res.error||res.data?.approval_digest!==key||res.data?.state!==state)throw new Error() }
      else {const res=await update;if(res.error)throw new Error()}
      return true
    } catch {
      console.warn('[genius] MCP receipt needs reconciliation', key.slice(0, 10))
      return false
    }
  }
}
