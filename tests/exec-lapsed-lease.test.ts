import { describe, expect, it } from 'vitest'
import { ExecutionManager } from '#/genius/exec/manager'
import { MemoryExecs } from '#/genius/exec/store'

describe('a retry recovers a turn whose worker died', () => {
  it('reclaims a running turn once its lease has lapsed, and refuses while it is still live', async () => {
    let t = 1_000_000
    const store = new MemoryExecs(() => t)
    const m = new ExecutionManager({ store, now: () => t, heartbeatMs: 1e9 })
    const ref = 'req_1'
    const { execution } = await store.begin({ workspaceId: 'w', kind: 'turn', ref, deadlineS: 300, maxAttempts: 3 })
    await store.move(execution.id, ['queued'], 'running') // the worker took it, then died: nothing renews the lease
    await store.touch(execution.id)
    const live = await m.run({ workspaceId: 'w', kind: 'turn', ref, maxAttempts: 3 }, async () => 'x')
    expect(live.inProgress).toBe(true)
    t += 130_000 // past the 120 s lease, inside the 300 s deadline
    const retry = await m.run({ workspaceId: 'w', kind: 'turn', ref, maxAttempts: 3 }, async () => 'ok')
    expect(retry.inProgress).toBeFalsy()
    expect(retry.state).toBe('succeeded')
  })
})
