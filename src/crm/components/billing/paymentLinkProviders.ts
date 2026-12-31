import { api } from '#/lib/api'
export const mcpLinkTools={stripe:'STRIPE_CREATE_PAYMENT_LINK',razorpay:'RAZORPAY_CREATE_PAYMENT_LINK'} as const
export type McpLinkProvider=keyof typeof mcpLinkTools
type Account={slug:string;server:string;status:string}
export async function connectedLinkProviders(workspaceId:string,signal:AbortSignal){
  const req=<T,>(b:Record<string,unknown>)=>api<T>('/api/integrations/genius',{method:'POST',body:{workspaceId,...b},signal})
  const status=await req<{configured:boolean;enabled:string[];accounts:Account[]}>({op:'list'})
  const available:Partial<Record<McpLinkProvider,string>>={}
  if(!status.configured)return available
  if(!Array.isArray(status.enabled)||!Array.isArray(status.accounts))throw Error('Could not verify payment connections.')
  await Promise.all((Object.keys(mcpLinkTools) as McpLinkProvider[]).map(async slug=>{
    const active=status.accounts.filter(a=>a.slug===slug&&a.status==='ACTIVE')
    if(active.length!==1||!status.enabled.includes(slug)||!active[0].server)return
    const d=await req<{tools:{name:string;status?:string;read:boolean}[]}>({op:'test',server:active[0].server})
    if(d.tools.some(t=>t.name===mcpLinkTools[slug]&&t.status==='approval'&&!t.read))available[slug]=active[0].server
  }))
  return available
}
export function linkArguments(provider:McpLinkProvider,amount:number|'',currency:string,title:string,email:string,reference:string){
  if(typeof amount!=='number'||!Number.isFinite(amount)||amount<=0||!/^\d{1,6}(?:\.\d{1,2})?$/.test(String(amount))||!title.trim()||title.trim().length>200)return null
  // Only currencies with exactly two decimals in this menu; avoid silently
  // misinterpreting amounts for zero/three-decimal or special currencies.
  if(provider==='stripe'&&!['USD','EUR','GBP','CAD','AUD','INR'].includes(currency)||provider==='razorpay'&&currency!=='INR')return null
  const [whole,decimal='']=String(amount).split('.')
  const minor=Number(whole)*100+Number(decimal.padEnd(2,'0'))
  if(!Number.isSafeInteger(minor)||minor<1||minor>99_999_999)return null
  if(provider==='stripe')return {line_items:[{quantity:1,price_data:{currency:currency.toLowerCase(),unit_amount:minor,product_data:{name:title.trim()}}}]}
  if(!/^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(email)||email.length>254||!/^[A-Za-z0-9][A-Za-z0-9_-]{1,39}$/.test(reference))return null
  return {amount:minor,currency,description:title.trim(),customer:{email},notify:{sms:false,email:false},reminder_enable:false,reference_id:reference}
}
