import { describe, expect, it } from 'vitest'
import { apps } from '#/genius/integrations'
import { scopedActionText } from '#/genius/intelligence/chatAction'
import { turnWriteAuthority } from '#/genius/intelligence/authority'
import { routeProviders } from '#/server/genius/providerRouting'

/** Verify that every installed app can enter the same explicit, scoped proposal mode.
 * This uses representative synthetic intent, not a claim every app implements the example.
 * Tool availability, arguments, permissions and approval still belong to the gateway. */
describe('all installed MCP app mentions use the same command-authority boundary',()=>{
  it('allows an explicit scoped write request across the installed catalog; never grants read-only, advice or negated writes',async()=>{
    const errors:string[]=[]
    for(const {slug,name} of apps){
      const message='@'+slug+' create an item named Example'
      const clean=scopedActionText(message,[slug])
      if(!turnWriteAuthority(clean,{externalApp:true}).allowed)errors.push(slug+': write command lost authority')
      if(turnWriteAuthority(clean,{externalApp:true,discussOnly:true}).allowed)errors.push(slug+': Read Only granted authority')
      if(turnWriteAuthority(scopedActionText('@'+slug+' how do I create an item?', [slug]),{externalApp:true}).allowed)errors.push(slug+': advice granted authority')
      if(turnWriteAuthority(scopedActionText('@'+slug+" don't create an item", [slug]),{externalApp:true}).allowed)errors.push(slug+': negation granted authority')
      try{
        const route=await routeProviders(message,undefined,async()=>[slug])
        if(route?.mcp.length!==1||route.mcp[0]!==slug||route.nativeMail||route.nativeMeeting)errors.push(slug+': wrong provider or native fallback')
      }catch(e){errors.push(slug+': '+(e instanceof Error?e.message:'route failed'))}
      const natural='Create an item named Example in '+name
      try{
        const route=await routeProviders(natural,undefined,async()=>[slug])
        if(route?.mcp.length!==1||route.mcp[0]!==slug||route.nativeMail||route.nativeMeeting)errors.push(slug+': natural name routed incorrectly')
        if(!turnWriteAuthority(scopedActionText(natural,[slug]),{externalApp:true}).allowed)errors.push(slug+': natural name lost write authority')
      }catch(e){errors.push(slug+': natural route '+(e instanceof Error?e.message:'failed'))}
    }
    expect(errors).toEqual([])
    expect(apps).toHaveLength(166)
  })
})
