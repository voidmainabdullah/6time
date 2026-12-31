import { ExecutionManager } from '#/genius/exec/manager'
import { MemoryExecs, RpcExecs, type ExecStore } from '#/genius/exec/store'
import { MemorySchedules, RpcSchedules, type ScheduleStore } from '#/genius/exec/schedule'
import { adminClient } from '#/server/context'
import { readConfig, type ServerConfig } from '#/server/env'

/** durable (service role) when the server can reach the database; in-process otherwise (single instance) */
const sharedExecs = new MemoryExecs()
const sharedSchedules = new MemorySchedules()
export const execStoreFor = (config: ServerConfig = readConfig()): ExecStore => (config.serviceRoleKey ? new RpcExecs(adminClient(config) as never) : sharedExecs)
export const scheduleStoreFor = (config: ServerConfig = readConfig()): ScheduleStore => (config.serviceRoleKey ? new RpcSchedules(adminClient(config) as never) : sharedSchedules)
export const execManagerFor = (config?: ServerConfig, store: ExecStore = execStoreFor(config)) => new ExecutionManager({ store })
