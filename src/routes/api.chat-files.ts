import { createFileRoute } from '@tanstack/react-router'

/**
 * The original files of the signed-in person's chats. POST stores one (multipart: file, workspaceId, threadId); GET ?ws=&id= returns its bytes,
 * GET ?ws= [&thread=] [&after=] lists them page by page; DELETE ?ws=&id= removes one. Answers `available: false` while migration 1040 is not applied.
 */
const run = ({ request }: { request: Request }) => handle(request)
async function handle(request: Request): Promise<Response> {
  const [{ crmRespond }, { requireUser }, files] = await Promise.all([import('#/server/crm/http'), import('#/server/context'), import('#/server/genius/chatFiles')])
  return crmRespond(async () => {
    const ctx = await requireUser(request)
    const q = new URL(request.url).searchParams
    if (request.method === 'POST') return { ok: true, ...(await files.uploadChatFile(ctx, request)) }
    if (request.method === 'DELETE') return { ok: true, deleted: await files.deleteChatFile(ctx, q.get('ws'), q.get('id')) }
    return q.has('id') ? files.readChatFile(ctx, q.get('ws'), q.get('id')) : { ok: true, ...(await files.listChatFiles(ctx, q.get('ws'), q.get('thread'), q.get('after'))) }
  })
}

export const Route = createFileRoute('/api/chat-files')({ server: { handlers: { GET: run, POST: run, DELETE: run } } })
