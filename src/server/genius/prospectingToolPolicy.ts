// Strict, documented single-business-record capability subset. Discovery remains dynamic.
// https://docs.composio.dev/toolkits/{apollo,clay,zoominfo,hunter,lusha,linkedin,leadiq,crunchbase,fullenrich}
export const PROSPECTING_TOOLKITS=new Set(['apollo','clay','zoominfo','hunter','lusha','linkedin','leadiq','crunchbase','fullenrich'])
export const documentedProspectingReads=new Set([
 'APOLLO_GET_ACCOUNT','APOLLO_GET_CONTACT','APOLLO_GET_CURRENT_USER_PROFILE',
 'CLAY_GET_CREDIT_BALANCE','CLAY_GET_CURRENT_USER','HUNTER_GET_LEAD','HUNTER_GET_USAGE',
 'LUSHA_GET_ACCOUNT_USAGE','LEADIQ_GET_ACCOUNT','LEADIQ_GET_USAGE','LEADIQ_GET_CONTACT_TRACKING_BALANCE',
 'LINKEDIN_GET_MY_INFO','LINKEDIN_WHO_AM_I','LINKEDIN_GET_COMPANY_INFO','LINKEDIN_GET_PERSON',
 'FULLENRICH_GET_CREDIT_BALANCE_V2',
])
// Lookups may use paid credits, even when the upstream provider says read-only. Require exact signed approval.
// No bulk, marketing, upload, scraping, reverse-email identity resolution, arbitrary routines or administrative actions.
export const documentedProspectingWrites=new Set([
 'APOLLO_ORGANIZATION_ENRICHMENT','APOLLO_GET_ORGANIZATION','APOLLO_PEOPLE_ENRICHMENT',
 'CLAY_SEARCH_PEOPLE_OR_COMPANIES',
 'ZOOMINFO_ENRICH_COMPANY','ZOOMINFO_ENRICH_CONTACT',
 'HUNTER_COMPANY_ENRICHMENT','HUNTER_EMAIL_FINDER','HUNTER_EMAIL_VERIFIER','HUNTER_PEOPLE_ENRICHMENT',
 'LUSHA_ENRICH_COMPANIES','LUSHA_ENRICH_CONTACTS',
 'LEADIQ_SEARCH_COMPANY','LEADIQ_SEARCH_PEOPLE',
 'CRUNCHBASE_GET_ENTITY',
 'FULLENRICH_LOOKUP_COMPANY','FULLENRICH_LOOKUP_PEOPLE',
])
const idRead=new Set(['APOLLO_GET_ACCOUNT','APOLLO_GET_CONTACT','APOLLO_GET_ORGANIZATION','HUNTER_GET_LEAD','LINKEDIN_GET_COMPANY_INFO','LINKEDIN_GET_PERSON'])
const searchOne=new Set(['CLAY_SEARCH_PEOPLE_OR_COMPANIES','LEADIQ_SEARCH_COMPANY','LEADIQ_SEARCH_PEOPLE'])
const companyOnly=new Set(['APOLLO_GET_ORGANIZATION','APOLLO_ORGANIZATION_ENRICHMENT','ZOOMINFO_ENRICH_COMPANY','HUNTER_COMPANY_ENRICHMENT','LUSHA_ENRICH_COMPANIES','LEADIQ_SEARCH_COMPANY','FULLENRICH_LOOKUP_COMPANY'])
const personOnly=new Set(['APOLLO_PEOPLE_ENRICHMENT','ZOOMINFO_ENRICH_CONTACT','HUNTER_EMAIL_FINDER','HUNTER_EMAIL_VERIFIER','HUNTER_PEOPLE_ENRICHMENT','LUSHA_ENRICH_CONTACTS','LEADIQ_SEARCH_PEOPLE','FULLENRICH_LOOKUP_PEOPLE'])
type Obj=Record<string,unknown>
const isObj=(v:unknown):v is Obj=>!!v&&typeof v==='object'&&!Array.isArray(v)
const cleanKey=(k:string)=>k.toLowerCase().replace(/[_-]/g,'')
const validDomain=(v:string)=>/^(?:[a-z0-9-]+\.)+[a-z]{2,63}$/i.test(v)&&v.length<=253
const privateDomains=/^(?:gmail|googlemail|outlook|hotmail|live|yahoo|icloud|aol|protonmail|proton|mail|gmx)\./i
const validBusinessEmail=(v:string)=>/^[^\s@]+@[^\s@]+$/.test(v)&&validDomain(v.split('@')[1])&&!privateDomains.test(v.split('@')[1])
const idKeys=new Set(['id','personid','contactid','companyid','organizationid','entityid','leadid','apolloid','linkedinid','urn','companyurn','personurn','identifier','entityidentifier','uuid','permalink'])
const limitKeys=new Set(['limit','pagesize','perpage','maxresults','resultlimit','maxrecords','count','size','first','numresults'])
const names=new Set(['name','fullname','contactname','personname','companyname','organizationname','firstname','lastname'])
const domainKeys=new Set(['domain','companydomain','organizationdomain','website','companywebsite','organizationwebsite','domainname'])
const emailKeys=new Set(['email','workemail','businessemail','professionalemail','emailaddress'])
const sensitive=/^(?:personalemails?|personalphones?|personalphonenumber|mobilephone|mobilephonenumber|homeaddress|residentialaddress|homephone|privateemail|privatenumber|birthdate|dateofbirth|dob|age|gender|race|ethnicity|religion|politicalaffiliation|sexualorientation|health|medical|disability|income|wealth|ssn|nationalid|passport|religiousbelief|criminalhistory|password|apikey|accesstoken|credentials|revealpersonalemails?|revealmobilephones?|revealphonenumber|revealphone|webhookurl|destinationurl|callbackurl|uploadurl)$/i
export function prospectingInputErrors(tool:string,args:unknown):string[]{
 if(!documentedProspectingReads.has(tool)&&!documentedProspectingWrites.has(tool))return []
 let identity=false,domain=false,email=false,first=false,last=false,full=false,limit=false,companyName=false,entityType=''
 const issues:string[]=[]
 const walk=(v:unknown,k='')=>{
  if(issues.length>=8)return
  const n=cleanKey(k)
  if(sensitive.test(n)&&v!==false&&v!==undefined&&v!==null){issues.push(k+': sensitive personal attributes or external destination are not supported');return}
  if(Array.isArray(v)){
   // Single target only; a list of requested output fields is also conservative and checked below.
   if(v.length>1)issues.push(k+': use only one explicit business record or filter at a time')
   for(const x of v)walk(x,k)
   return
  }
  if(isObj(v)){for(const [child,x]of Object.entries(v))walk(x,child);return}
  if(limitKeys.has(n)){if(v===1||v==='1')limit=true;else issues.push(k+': limit the result to one record')}
  if(/^(page|pagenumber|offset|skip|cursor|pagetoken|nextpagetoken)$/i.test(n)&&![0,1,'0','1',null,''].includes(v as never))issues.push(k+': pagination or offset retrieval is not supported')
  if(idKeys.has(n)&&((typeof v==='string'&&v.trim()&&v.length<=250)||(typeof v==='number'&&Number.isSafeInteger(v)&&v>0)))identity=true
  if(typeof v!=='string')return
  const x=v.trim()
  if(!x)return
  if(domainKeys.has(n)){
   const parsed=x.replace(/^https?:\/\//i,'').replace(/\/$/,'')
   if(validDomain(parsed)&&!privateDomains.test(parsed))domain=true;else issues.push(k+': supply an exact business domain, not a personal email domain or arbitrary URL')
  }
  if(emailKeys.has(n)){if(validBusinessEmail(x))email=true;else issues.push(k+': use a professional business email, not personal webmail')}
  if(names.has(n)){if(n==='firstname')first=true;else if(n==='lastname')last=true;else if(n==='companyname'||n==='organizationname')companyName=true;else full=true}
  if(['entitytype','entitycollection','collectionid','entity','collection'].includes(n))entityType=x.toLowerCase()
 }
 walk(args)
 if(idRead.has(tool)&&!identity)issues.push('identifier: select the exact provider record identifier')
 if(documentedProspectingWrites.has(tool)){
   // Existing provider ID, professional email, or confirmed name and business domain. No broad filter-based person searches.
   const person=identity||email||((first&&last||full)&&domain)
   const org=identity||domain
   if(tool==='CRUNCHBASE_GET_ENTITY'){
     if(!identity||!['organizations','organization','company','companies'].includes(entityType))issues.push('entity: use only the exact organization identifier and organization collection')
   }else if(companyOnly.has(tool)&&!org)issues.push('target: exact company identifier or business domain required')
   else if(personOnly.has(tool)&&!person)issues.push('target: exact professional identity, business email, or full name plus company domain required')
   else if(tool==='CLAY_SEARCH_PEOPLE_OR_COMPANIES'&&!(org&&(companyName||!full)||person))issues.push('target: identify one business entity by exact domain/ID or person and company domain')
   if(searchOne.has(tool)&&!limit)issues.push('limit: provider schema must permit an explicit one-result bound')
 }
 return issues.slice(0,8)
}
export function prospectingToolGuidance(slug:string):string {
 return (slug==='linkedin'?' Use only authorized existing profile/company IDs; never scrape or infer arbitrary profiles.':slug==='crunchbase'?' Use exact organization ID and organization collection only; no people searches.':' Use only one confirmed professional/business target, exact domain/work email or provider identifier; provider lookup may consume credits.')+' Never claim returned data is verified when status is unknown, never use private/sensitive personal data, and never update a CRM record without separate explicit approval for the exact fields and values.'
}
