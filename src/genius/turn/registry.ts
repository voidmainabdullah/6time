import { MAX_CAPABILITIES_PER_ROUTE, type Capability, type Surface, type TurnKind } from './contracts'

/** The one place capabilities are registered. A new capability is registered here, not wired into a pipeline. */
export class CapabilityRegistry {
  private readonly byId = new Map<string, Capability<any, any>>()

  register<I, O>(c: Capability<I, O>): this {
    if (this.byId.has(c.id)) throw new Error(`capability ${c.id} is already registered`)
    if (!/^[a-z]+\.[A-Za-z]+$/.test(c.id)) throw new Error(`capability id ${c.id} must look like "domain.action"`)
    if (c.description.trim().length < 30) throw new Error(`capability ${c.id} needs a real description: it is the routing interface`)
    this.byId.set(c.id, c as Capability<any, any>)
    return this
  }

  get(id: string): Capability<any, any> | undefined { return this.byId.get(id) }
  all(): Capability<any, any>[] { return [...this.byId.values()] }

  /** the subset visible to one route; never more than MAX_CAPABILITIES_PER_ROUTE */
  visible(surface: Surface, kind: TurnKind): Capability<any, any>[] {
    const hit = this.all().filter((c) => c.surfaces.includes(surface) && c.kinds.includes(kind))
    if (hit.length > MAX_CAPABILITIES_PER_ROUTE) throw new Error(`route ${surface}/${kind} exposes ${hit.length} capabilities (max ${MAX_CAPABILITIES_PER_ROUTE})`)
    return hit
  }
}
