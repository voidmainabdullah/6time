import { createFileRoute } from '@tanstack/react-router'

/**
 * POST /api/genius/turn: the ONE server entry for every Genius request (ADR-001). The caller is the verified signed-in user.
 * The body is a TurnEnvelope: free text is routed on the server, or one named capability is addressed (approve, decide, status...).
 * The response is the capability's own payload plus `turn` (server-issued id, trace id, kind, capability, replayed).
 * The handler lives in server/genius/turnEndpoint.ts and is loaded on demand: every page and API route shares this route tree, and none
 * of them needs the assistant's code.
 */
export const Route = createFileRoute('/api/genius/turn')({
  server: {
    handlers: {
      POST: async ({ request }: { request: Request }) => (await import('#/server/genius/turnEndpoint')).turnPost(request),
    },
  },
})
