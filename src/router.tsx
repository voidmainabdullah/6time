import { createRouter as createTanStackRouter } from '@tanstack/react-router'
import { PageSkeleton } from '#/components/ui/misc'
import { RouteError } from '#/components/layout/RouteError'
import { routeTree } from './routeTree.gen'

export function getRouter() {
  const router = createTanStackRouter({
    routeTree,
    scrollRestoration: true,
    defaultPreload: 'intent',
    defaultPreloadStaleTime: 0,
    // Show a reserved layout only for a genuinely pending navigation.
    // No minimum display time: ready content appears immediately.
    defaultPendingComponent: () => <div className="mx-auto w-full max-w-6xl p-4 sm:p-6"><PageSkeleton variant="table" label="Opening page…" /></div>,
    defaultPendingMs: 150,
    defaultPendingMinMs: 0,
    defaultErrorComponent: RouteError,
  })

  return router
}

declare module '@tanstack/react-router' {
  interface Register {
    router: ReturnType<typeof getRouter>
  }
}
