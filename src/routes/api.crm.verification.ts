import { createFileRoute } from '@tanstack/react-router'
import { requireCrmUser } from '#/server/crm/context'
import { crmRespond } from '#/server/crm/http'
import { readJson } from '#/server/http'
import { VerificationBody, handleVerification } from '#/server/verification/service'

export const Route = createFileRoute('/api/crm/verification')({
  server: { handlers: { POST: ({ request }: { request: Request }) => crmRespond(async () => {
    const ctx = await requireCrmUser(request)
    const body = await readJson(request, v => VerificationBody.parse(v))
    return handleVerification(ctx, body)
  }) } },
})
