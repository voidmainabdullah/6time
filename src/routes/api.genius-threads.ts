import { createFileRoute } from '@tanstack/react-router'

/**
 * POST /api/genius-threads: the signed-in person's saved Genius conversations (open, list, search, sync, archive, share, delete, export) and
 * their "do not remember me" switch. Runs as them in the database. Answers `available: false` while migration 1010 is not applied.
 */
export const Route = createFileRoute('/api/genius-threads')({
  server: {
    handlers: {
      POST: async ({ request }: { request: Request }) => {
        const [{ crmRespond }, { requireCrmUser }, { readJson }, { ThreadsBody }, { handleThreads }] = await Promise.all([import('#/server/crm/http'), import('#/server/crm/context'), import('#/server/http'), import('#/genius/threads/contracts'), import('#/server/genius/threads')])
        return crmRespond(async () => {
          const ctx = await requireCrmUser(request)
          const body = await readJson(request, (v) => ThreadsBody.parse(v))
          const out = await handleThreads(ctx, body)
          // the chat is gone, and with it the right to its files; their bytes are removed now, or by the next scheduled pass
          if (body.action === 'delete' && ctx.config.serviceRoleKey) {
            const [{ adminClient }, { sweepFiles }] = await Promise.all([import('#/server/context'), import('#/server/genius/chatFiles')])
            await sweepFiles(adminClient(ctx.config)).catch(() => null)
          }
          return out
        })
      },
    },
  },
})
