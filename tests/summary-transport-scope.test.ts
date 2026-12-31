import {beforeEach,afterEach,it,expect,vi} from 'vitest'
const token=vi.hoisted(()=>vi.fn())
vi.mock('#/genius/auth/authStore',async original=>({...await original<typeof import('#/genius/auth/authStore')>(),getAccessToken:token}))
import {httpTransport} from '#/genius/service/transport'
import {useAuthStore} from '#/genius/auth/authStore'
import {GenerateWire} from '#/genius/ai/wire'
const req=GenerateWire.parse({workspaceId:'workspace',correlationId:'summary-safe',operation:'question',kind:'answer',mode:'generate',tier:'fast',discussOnly:true,isolatedAnswer:true,variable:{request:'Summarize safe data',data:{facts:[{label:'status',value:'Active'}]}}})
const jwt=(sub:string)=>'head.'+btoa(JSON.stringify({sub}))+'.signature'
const fetchMock=vi.fn(async()=>Response.json({ok:false,code:'bad_request'}))
beforeEach(()=>{useAuthStore.setState({status:'signedIn',userId:'actor-a'});token.mockReset();fetchMock.mockClear();vi.stubGlobal('fetch',fetchMock)})
afterEach(()=>vi.unstubAllGlobals())
it('does not send old summary facts with a newly switched account bearer',async()=>{
 let resolve!:(v:string)=>void;token.mockReturnValueOnce(new Promise(r=>resolve=r))
 const pending=httpTransport(req,'actor-a')
 useAuthStore.setState({userId:'actor-b'});resolve(jwt('actor-b'))
 expect(await pending).toMatchObject({ok:false,code:'auth_required'});expect(fetchMock).not.toHaveBeenCalled()
})
it('denies mismatched token subject even if local account state has not changed',async()=>{
 token.mockResolvedValue(jwt('actor-b'));expect(await httpTransport(req,'actor-a')).toMatchObject({ok:false,code:'auth_required'});expect(fetchMock).not.toHaveBeenCalled()
})
