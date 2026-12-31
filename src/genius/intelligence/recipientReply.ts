/** A browser clarification may carry an opaque server proof for the exact CRM recipient.
 * This is context only, never a confirmation for sending/saving. */
export const RECIPIENT_CONTEXT_MARK = '\n\nRecipient context: '
const ADDRESS = /^[^\s@,;<>()[\]:]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/u
export function recipientAddress(text: string): string | undefined {
  const value = text.trim().replace(/^(?:(?:his|her|their|the)\s+)?(?:e-?mail(?:\s+address)?\s*(?:is|:|=)\s*|it is\s+|(?:uska|uski|iska|iski)\s+e-?mail\s+)/i, '').replace(/\s+(?:hai|he|h)$/i, '').trim().replace(/\.$/, '')
  if (value.length > 254 || !ADDRESS.test(value)) return undefined
  return value
}
