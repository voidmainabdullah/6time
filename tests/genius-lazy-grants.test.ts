import { describe, expect, it } from 'vitest'
import { lazyGrantDeps } from '#/server/genius/turn'
import { ApiError } from '#/server/http'

describe('lazyGrantDeps: chat/read turns must not need EXECUTION_SIGNING_SECRET', () => {
  it('builds without the secret and only refuses when an execution path touches the grants', () => {
    const d = lazyGrantDeps({ env: {}, config: {} as never })
    expect(d.secret).toBe('')
    let err: unknown
    try { void d.grants.store } catch (e) { err = e }
    expect(err).toBeInstanceOf(ApiError)
    expect((err as ApiError).code).toBe('setup_required')
    expect((err as ApiError).status).toBe(503)
  })
})
