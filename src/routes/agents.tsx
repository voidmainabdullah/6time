import { createFileRoute, redirect } from '@tanstack/react-router'

// Agent administration is hidden from the current product preview. The
// underlying agents engine and data remain unchanged.
export const Route = createFileRoute('/agents')({
  beforeLoad: () => { throw redirect({ to: '/overview', replace: true }) },
})
