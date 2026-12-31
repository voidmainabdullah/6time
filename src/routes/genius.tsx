import { createFileRoute } from '@tanstack/react-router'
import { GeniusPage } from '#/pages/GeniusPage'

const id = (x: unknown) => (typeof x === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(x) ? x : undefined)

/** `w` and `chat` name one saved conversation, so its address can be kept and opened again later (hooks/useChatAddress.ts) */
export const Route = createFileRoute('/genius')({
  validateSearch: (s: Record<string, unknown>): { w?: string; chat?: string; resume?: string; connection?: string } => ({ w: id(s.w), chat: id(s.chat), ...(typeof s.connection === 'string' && /^[a-z0-9_]{1,60}$/.test(s.connection) ? { connection: s.connection } : {}), ...(typeof s.resume === 'string' && /^[A-Za-z0-9_-]{43}$/.test(s.resume) ? { resume: s.resume } : {}) }),
  head: () => ({ meta: [{ title: 'Genius · Zedue' }] }),
  component: GeniusPage,
})
