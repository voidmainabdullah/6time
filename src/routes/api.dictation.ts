import { createFileRoute } from '@tanstack/react-router'

export const Route = createFileRoute('/api/dictation')({
  server: { handlers: {
    POST: async ({ request }: { request: Request }) => {
      const [{ respond }, { requireUser }, { handleDictation }] = await Promise.all([
        import('#/server/http'), import('#/server/context'), import('#/server/dictation'),
      ])
      return respond(async () => ({ ok: true, ...await handleDictation(await requireUser(request), request) }))
    },
  } },
})
