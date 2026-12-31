/**
 * Bounded validation of the provider's actual tool schema before an email/contact action is proposed or dispatched.
 * It handles JSON Schema object/array/scalar constraints and local definitions used by these Composio toolkits.
 * Unsupported external references fail closed. The provider remains the authority for account-specific validity.
 */
import {validCalendarDate,validCalendarTimestamp,validCalendarTime} from './schedulingToolSchema'
type Obj = Record<string, unknown>
const object = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v)
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
const keys = (v: unknown): string[] => Array.isArray(v) ? v.filter((k): k is string => typeof k === 'string') : []
const typeOf = (v: unknown, t: string) => {
  switch (t) {
    case 'null': return v === null
    case 'array': return Array.isArray(v)
    case 'object': return object(v)
    case 'integer': return typeof v === 'number' && Number.isInteger(v)
    case 'number': return typeof v === 'number' && Number.isFinite(v)
    default: return typeof v === t
  }
}
export function mailToolErrors(schema: unknown, args: unknown, scheduling=false): string[] {
  let visits = 0
  const root = schema
  const localRef = (ref: string): unknown => {
    if (ref === '#') return root
    if (!ref.startsWith('#/')) return undefined
    let target: unknown = root
    for (const part of ref.slice(2).split('/')) {
      const key = part.replace(/~1/g, '/').replace(/~0/g, '~')
      if (!object(target) || !Object.hasOwn(target,key)) return undefined
      target = target[key]
    }
    return target
  }
  const walk = (node: unknown, value: unknown, path: string, depth: number): string[] => {
    if (++visits > 2400 || depth > 20) return [path + ': schema exceeds validation bounds']
    if (node === true) return []
    if (node === false) return [path + ': not permitted by tool schema']
    if (!object(node)) return [path + ': unsupported tool schema']
    const out: string[] = []
    if (typeof node.$ref === 'string') {
      const target = localRef(node.$ref)
      if (target === undefined) return [path + ': unsupported schema reference']
      out.push(...walk(target,value,path,depth+1))
    }
    const types = typeof node.type === 'string' ? [node.type] : keys(node.type)
    if (value === null && node.nullable === true) return []
    if (types.length && !types.some(t => typeOf(value,t))) return [path + ': expected ' + types.join(' or ')]
    if (Object.hasOwn(node,'const') && !same(value,node.const)) out.push(path + ': fixed value required')
    if (Array.isArray(node.enum) && !node.enum.some(v => same(v,value))) out.push(path + ': choose an allowed value')
    if (Array.isArray(node.allOf)) for (const child of node.allOf) out.push(...walk(child,value,path,depth+1))
    for (const key of ['anyOf','oneOf'] as const) if (Array.isArray(node[key])) {
      const options = node[key] as unknown[]
      const matches = options.filter(child => walk(child,value,path,depth+1).length === 0).length
      if (!matches || (key === 'oneOf' && matches !== 1)) out.push(path + ': does not match ' + key + ' alternatives')
    }
    if (Object.hasOwn(node,'not') && walk(node.not,value,path,depth+1).length === 0) out.push(path + ': prohibited shape')
    if (typeof value === 'string') {
      if (typeof node.minLength === 'number' && [...value].length < node.minLength) out.push(path + ': too short')
      if (typeof node.maxLength === 'number' && [...value].length > node.maxLength) out.push(path + ': too long')
      // Do not run a provider-supplied regex: it can cause unbounded computation in the Worker. Common formats are checked.
      if (node.format === 'email' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) out.push(path + ': invalid email')
      if (node.format === 'uri' && !URL.canParse(value)) out.push(path + ': invalid URI')
      if(scheduling&&node.format==='date'&&!validCalendarDate(value))out.push(path+': invalid calendar date')
      if(scheduling&&node.format==='time'&&!validCalendarTime(value))out.push(path+': invalid clock time')
      // Graph can use local dateTime plus timeZone. Scheduling-specific checks require the zone rather than assuming UTC.
      if(scheduling&&node.format==='date-time'&&!validCalendarTimestamp(value))out.push(path+': invalid calendar date/time')
    }
    if (typeof value === 'number') {
      if (typeof node.minimum === 'number' && value < node.minimum) out.push(path + ': below minimum')
      if (typeof node.maximum === 'number' && value > node.maximum) out.push(path + ': above maximum')
      if (typeof node.exclusiveMinimum === 'number' && value <= node.exclusiveMinimum) out.push(path + ': below exclusive minimum')
      if (typeof node.exclusiveMaximum === 'number' && value >= node.exclusiveMaximum) out.push(path + ': above exclusive maximum')
    }
    if (Array.isArray(value)) {
      if (typeof node.minItems === 'number' && value.length < node.minItems) out.push(path + ': too few items')
      if (typeof node.maxItems === 'number' && value.length > node.maxItems) out.push(path + ': too many items')
      if (value.length > 500) return [path + ': too many items for one tool call']
      if (node.uniqueItems === true && new Set(value.map(v => JSON.stringify(v))).size !== value.length) out.push(path + ': repeated items')
      if (node.items !== undefined && !Array.isArray(node.items)) for (let i=0;i<value.length && out.length<8;i++) out.push(...walk(node.items,value[i],path + '['+i+']',depth+1))
      if (Array.isArray(node.prefixItems)) for (let i=0;i<node.prefixItems.length && i<value.length;i++) out.push(...walk(node.prefixItems[i],value[i],path + '['+i+']',depth+1))
    }
    if (object(value)) {
      const props = object(node.properties) ? node.properties : {}
      for (const k of keys(node.required)) if (!Object.hasOwn(value,k)) out.push(path + '.' + k + ': required')
      for (const [k,v] of Object.entries(value)) {
        if (out.length >= 8) break
        if (Object.hasOwn(props,k)) out.push(...walk(props[k],v,path + '.' + k,depth+1))
        else if (node.additionalProperties === false) out.push(path + '.' + k + ': unknown field')
        else if (object(node.additionalProperties)) out.push(...walk(node.additionalProperties,v,path + '.' + k,depth+1))
      }
    }
    return out.slice(0,8)
  }
  return walk(root,args,'arguments',0).slice(0,8).map(e => e.slice(0,200))
}

/** A model-facing copy expands local refs without weakening server validation or changing the provider contract. */
export function mailModelSchema(schema:unknown): Obj|undefined {
  if (!object(schema)) return undefined
  let visits=0
  const resolve=(ref:string):unknown=>{
    if(ref==='#')return schema
    if(!ref.startsWith('#/'))return undefined
    let v:unknown=schema
    for(const part of ref.slice(2).split('/')){
      const key=part.replace(/~1/g,'/').replace(/~0/g,'~')
      if(!object(v)||!Object.hasOwn(v,key))return undefined
      v=v[key]
    }
    return v
  }
  function walk(node:unknown, depth:number, chain:Set<string>):Obj|undefined {
    if(++visits>4000||depth>24||!object(node))return undefined
    const out:Obj={}
    if(typeof node.$ref==='string'){
      if(chain.has(node.$ref))return undefined
      const target=walk(resolve(node.$ref),depth+1,new Set([...chain,node.$ref]))
      if(!target)return undefined
      Object.assign(out,target)
    }
    for(const [k,v] of Object.entries(node)){
      if(k==='$defs'||k==='definitions'||k==='$ref')continue
      if(k==='properties'&&object(v)){
        const props:Obj={}
        for(const [name,child] of Object.entries(v)){
          if(child===true){props[name]={};continue}
          if(child===false)return undefined
          const next=walk(child,depth+1,chain)
          if(!next)return undefined
          props[name]=next
        }
        out.properties={...(object(out.properties)?out.properties:{}),...props}
      }else if(k==='items'&&object(v)){
        const next=walk(v,depth+1,chain);if(!next)return undefined
        out.items=next
      }else if((k==='anyOf'||k==='oneOf')&&Array.isArray(v)){
        const options:Obj[]=[]
        for(const child of v){const next=walk(child,depth+1,chain);if(!next)return undefined;options.push(next)}
        out.anyOf=options
      }else if(k==='allOf'&&Array.isArray(v)){
        // Compose object branches; duplicate property names would require preserving an intersection the model may not support.
        for(const child of v){
          const next=walk(child,depth+1,chain);if(!next)return undefined
          if(next.type&&next.type!=='object')return undefined
          const p=object(out.properties)?out.properties:{}, q=object(next.properties)?next.properties:{}
          if(Object.keys(q).some(key=>Object.hasOwn(p,key)&&!same(p[key],q[key])))return undefined
          out.properties={...p,...q}
          out.required=[...new Set([...keys(out.required),...keys(next.required)])]
          if(next.additionalProperties===false)out.additionalProperties=false
          if(next.type==='object')out.type='object'
        }
      }else if(k==='required'){
        out.required=[...new Set([...keys(out.required),...keys(v)])]
      }else if(k==='type'||k==='description'||k==='enum'||k==='minimum'||k==='maximum'||k==='additionalProperties'){
        if(k==='additionalProperties'&&object(v)){const next=walk(v,depth+1,chain);if(!next)return undefined;out[k]=next}
        else out[k]=v
      }
    }
    return out
  }
  return walk(schema,0,new Set())
}
