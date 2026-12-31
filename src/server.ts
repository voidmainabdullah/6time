/**
 * The server entry. Every request is answered by TanStack Start exactly as with its default entry, except that a Genius turn goes straight to
 * its endpoint: Start's route tree holds every page of the site, and on a fresh instance a "Hello" had to wait for all of that code to load.
 * It is the same function the route file calls (routes/api.genius.turn.ts), so sign-in, policy, approval and billing checks are identical.
 */
type Handler = (request: Request, ...rest: unknown[]) => Promise<Response>
let app: Promise<Handler> | undefined

async function loadApp(): Promise<Handler> {
  const { createStartHandler, defaultStreamHandler } = await import('@tanstack/react-start/server')
  return createStartHandler(defaultStreamHandler) as Handler
}

export default {
  async fetch(request: Request, ...rest: unknown[]): Promise<Response> {
    if (request.method === 'POST' && new URL(request.url).pathname === '/api/genius/turn') return (await import('#/server/genius/turnEndpoint')).turnPost(request)
    // a load that failed is tried again by the next request instead of failing all of them
    app ??= loadApp().catch((e: unknown) => { app = undefined; throw e })
    return (await app)(request, ...rest)
  },
}
