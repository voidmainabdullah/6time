import {describe,it,expect} from 'vitest'
import {rankTools,initialToolLimit} from '#/server/genius/toolRetrieval'
import {apps,integrationNames} from '#/genius/integrations'
const tools=['GMAIL_SEND_EMAIL','GMAIL_FETCH_EMAILS','GMAIL_CREATE_LABEL','GMAIL_LIST_LABELS','GMAIL_REPLY_TO_THREAD','GMAIL_DELETE_MESSAGE'].map(name=>({name,description:name.replaceAll('_',' ')}))
describe('shortlist retrieval development cases',()=>{
 it.each([
 ['GMAIL_REPLY_TO_THREAD','GMAIL_REPLY_TO_THREAD'],['Gmail se mail bhejo','GMAIL_SEND_EMAIL'],['Gmail ki labels dikhao','GMAIL_LIST_LABELS'],['Gmail ईमेल भेजो','GMAIL_SEND_EMAIL'],['make a new label in Gmail','GMAIL_CREATE_LABEL'],['reply to a conversation','GMAIL_REPLY_TO_THREAD'],
 ])('retrieves %s', (message,id)=>{expect(rankTools(tools,message)[0]?.tool.name).toBe(id)})
 it('retains both positive action entities for compound requests',()=>{const result=rankTools(tools,'find emails then reply to conversation').slice(0,5).map(r=>r.tool.name);expect(result).toContain('GMAIL_FETCH_EMAILS');expect(result).toContain('GMAIL_REPLY_TO_THREAD')})
 it('does not reward a prohibited send action when user explicitly asks for a read',()=>{
   const result=rankTools(tools,"Do not send emails, just show unread emails")
   expect(result[0]?.tool.name).toBe('GMAIL_FETCH_EMAILS')
   expect(result.find(r=>r.tool.name==='GMAIL_SEND_EMAIL')?.score).toBe(0)
 })
 it('excludes an explicitly negated tool ID, but preserves positive exact discovery',()=>{
   expect(rankTools(tools,"Don't use GMAIL_SEND_EMAIL; list emails").find(r=>r.tool.name==='GMAIL_SEND_EMAIL')?.score).toBe(0)
   expect(rankTools(tools,'GMAIL_SEND_EMAIL')[0]?.tool.name).toBe('GMAIL_SEND_EMAIL')
   expect(rankTools(tools,'Do not use GMAIL_SEND_EMAIL')[0]?.tool.name).not.toBe('GMAIL_SEND_EMAIL')
   for(const name of ['CALENDLY_GET_INVITEE_NO_SHOW','CALENDLY_INVITEE_NO_SHOW','DATABRICKS_ML_MAT_FEATURES_GET_FEATURE_TAG','DATABRICKS_ML_MAT_FEATURES_UPDATE_FEATURE_TAG'])expect(rankTools([{name}],name)[0]?.score).toBe(10000)
 })
 it('understands native-language negation and Urdu/Hindi reading requests',()=>{
   expect(rankTools(tools,'ایمیل بھیجیں نہیں، میل پڑھیں')[0]?.tool.name).toBe('GMAIL_FETCH_EMAILS')
   expect(rankTools(tools,'ईमेल नहीं भेजें, ईमेल दिखाएं')[0]?.tool.name).toBe('GMAIL_FETCH_EMAILS')
 })
 it('interleaves actions over clauses instead of burying a second requested action',()=>{
   const many=Array.from({length:30},(_,i)=>({name:`MAIL_LIST_EMAILS_PAGE_${i}`,description:'List emails'}))
   const result=rankTools([...many,{name:'CRM_CREATE_CONTACT',description:'Create a contact'}],'list my emails then create a contact').slice(0,3)
   expect(result.map(r=>r.tool.name)).toContain('CRM_CREATE_CONTACT')
 })
 it('bounded shortlist and scope for all 166 catalogue entries',()=>{
   expect(apps).toHaveLength(166)
   for(const app of apps)expect(integrationNames('@'+app.slug+' find a record')).toContain(app.slug)
   const picked=integrationNames(apps.map(a=>'@'+a.slug).join(' ')+' search')
   expect(picked.length).toBeLessThanOrEqual(8)
   for(let n=1;n<=8;n++)expect(initialToolLimit(n)*n).toBeLessThanOrEqual(40)
 })
})

it('maps CRM field terminology to provider properties rather than unrelated read tools',()=>{
  const names=['HUBSPOT_CREATE_PROPERTY_FOR_SPECIFIED_OBJECT_TYPE','HUBSPOT_GET_PROPERTY','HUBSPOT_GET_CONTACT','HUBSPOT_LIST_CONTACTS','HUBSPOT_UPDATE_PROPERTY'].map(name=>({name,description:name.replaceAll('_',' ')}))
  expect(rankTools(names,'Create email field in HubSpot contacts')[0]?.tool.name).toBe('HUBSPOT_CREATE_PROPERTY_FOR_SPECIFIED_OBJECT_TYPE')
  expect(rankTools([{name:'RESEND_GET_EMAIL'},{name:'RESEND_SEND_EMAIL'}],'swend email via Resend')[0]?.tool.name).toBe('RESEND_SEND_EMAIL')
})
