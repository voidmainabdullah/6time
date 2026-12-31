/** Deterministic shortlist relevance, never an authorization or intent grant.
 * Separate action/entity features and bound description influence. Exact IDs always win.
 * No external calls, embeddings, credentials or model-specific dependencies. */
const GROUPS: Record<string,string[]> = {
 list:['فہرست','دکھاؤ','دکھائیں','دیکھو','دکھانا','सूची','दिखाएं','दिखाना','list','browse','enumerate','show','dikhao','dekhao','dikha','dekhna','dekho','दिखाओ','देखो'],
 search:['تلاش','ڈھونڈو','تلاشیں','ढूँढो','ढूंढें','खोजें','search','find','lookup','locate','filter','dhundo','dhoondo','talash','khojo','ढूंढो','खोजो'],
 get:['پڑھو','پڑھیں','معلومات','पढ़ें','जानकारी','get','retrieve','fetch','read','view','inspect','detail','parho','padho','पढ़ो'],
 create:['بناؤ','بنائیں','بنائیں','نیا','बनाएं','बना','जोड़ें','create','add','insert','make','new','generate','banao','bana','daalo','बनाओ','जोड़ो'],
 update:['بدلو','بدلیں','تبدیل','बदलें','अपडेट','update','edit','modify','change','patch','set','correct','badlo','बदलो'],
 send:['بھیجیں','بھیجنا','بھیج','ارسال','भेजें','भेज','send','swend','sned','deliver','mailout','dispatch','bhejo','bhejna','bhej','भेजो','भेजना','بھیجو'],
 reply:['جواب','جوابدیں','उत्तर','reply','respond','answer','jawab','jawaab','जवाब'],
 delete:['حذف','مٹاؤ','हटाएं','मिटाएं','delete','remove','destroy','purge','drop','hatao','मिटाओ','हटाओ'],
 cancel:['cancel','abort','revoke','void','terminate','रद्द'],
 schedule:['شیڈول','مقرر','بک','रखो','तय','schedule','book','reserve','arrange','rakho','rakh','बुक','शेड्यूल'],
 verify:['verify','validate','check','confirm','inspect'],
 download:['download','export','extract'], upload:['upload','import'],
 email:['ایمیل','میل','ای','ईमेलों','email','mail','inbox','emails','mails','ईमेल','मेल'],
 message:['پیغام','میسج','संदेश','मैसेजेस','message','sms','text','messages','मैसेज'],
 event:['event','appointment','booking','reservation','events'],
 meeting:['میٹنگ','ملاقات','बैठक','meeting','meet','conference','call','meetings','मीटिंग'],
 contact:['رابطہ','رابطے','संपर्क','contact','person','people','contacts','persons'],
 deal:['ڈیل','سودا','डील','सौदा','deal','opportunity','opportunities','deals'],
 company:['کمپنی','ادارہ','कंपनी','company','organization','organisation','business','companies'],
 file:['فائل','دستاویز','फ़ाइल','फाइल','दस्तावेज़','file','document','attachment','files','documents','attachments'],
 row:['ریکارڈ','قطار','पंक्ति','रिकॉर्ड','row','record','entry','rows','records','entries'],
 payment:['ادائیگی','پیسے','भुगतान','payment','charge','payments','charges','पैसे'],
 property:['property','properties','field','fields','customfield','customfields','column','columns','فیلڈ','فیلڈز','फ़ील्ड','फील्ड'],
 label:['لیبل','लेबल','label','tag','labels','tags'],
 availability:['availability','available','free','busy','slot','slots'],
 unread:['ناخواندہ','अपठित','unread','unseen'], conversation:['conversation','thread','threads','conversations'],
 calendar:['کیلنڈر','कैलेंडर','calendar','calendars'], invoice:['انوائس','بل','बिल','इनवॉइस','invoice','bill','invoices','bills'],
 note:['نوٹ','नोट','note','notes','memo'], owner:['owner','assignee'],
}
const ACTIONS = new Set(['list','search','get','create','update','send','reply','delete','cancel','schedule','verify','download','upload','append','post','publish','comment','archive','restore','resolve','reopen','complete','forward','label','pin','enroll'])
const READS = new Set(['list','search','get','verify'])
const DANGEROUS = new Set(['delete','cancel'])
const synonyms = new Map<string,string>()
for(const [key,values] of Object.entries(GROUPS))for(const value of values)if(!synonyms.has(value))synonyms.set(value,key)
const STOP=new Set('نہ نہیں مت کریں کرو کرنا مجھے میرے میری میرا کو کی کے پر اور پھر سے میں کا یہ وہ آپ براہ کرم جو चाहिए करना करो करें मुझे मेरे मेरी मेरा को की के पर और फिर से में का यह वह आप कृपया नहीं मत ना don t not never no without except avoid nahi nahin mat na the a an and or for with from that this my me i you in to of is are on by please kindly can could would want need karo kar do dein hai hain mujhe mera meri mere ka ki ke ko se mein main par aur bhi bhai mujko uska iska it its any all then afterwards pehle phir wala wali wale tool tools app apps use using through via mcp composio'.split(' '))
function words(text:string):string[]{
 return text.normalize('NFKC').toLowerCase().replace(/\b(?:https?:\/\/\S+|[^\s@]+@[^\s@]+\.\w+)\b/gu,' ').match(/[\p{L}\p{M}\p{N}]+/gu)??[]
}
const canonical=(word:string)=>synonyms.get(word)??(word.length>4&&word.endsWith('s')&&!word.endsWith('ss')?word.slice(0,-1):word)
function features(text:string,limit=160){return new Set(words(text).slice(0,limit).filter(x=>!STOP.has(x)&&!/^\d+$/.test(x)).map(canonical))}
export interface RankedTool {name:string;description?:string}
export interface RetrievalQuery {exact:Set<string>;negatedExact:Set<string>;terms:Set<string>;actions:Set<string>;negated:Set<string>;literal:Set<string>}
/** Exact catalogue IDs may begin/end in underscores (e.g. _21RISK and Trello). */
const TOOL_ID_SOURCE='(?<![A-Z0-9_])_?[A-Z0-9]+(?:_+[A-Z0-9]+)+_*(?![A-Z0-9_])'
const toolIds=()=>new RegExp(TOOL_ID_SOURCE,'gi')
export const exactToolId=(text:string)=>/^_?[A-Z0-9]+(?:_+[A-Z0-9]+){2,}_*$/i.test(text.trim())
export function prepareToolQuery(message:string):RetrievalQuery {
 const terms=features(message),literal=new Set(words(message)),negated=new Set<string>(),positive=new Set<string>(),negatedExact=new Set<string>()
 // Distinguish prohibition from recommendation; do not let a negated write verb boost shortlist relevance.
 // Scope resets on clause boundaries; Urdu/Hindi commonly place the negation directly after the verb.
 for(const clause of message.split(/[,;.!?،؛؟।]|\b(?:and then|but|instead|then|phir|lekin|magar)\b|(?:लेकिन|फिर|مگر|پھر)/giu)){
  const normalizedClause=clause.replace(/\b(?:don't|doesn't|cannot|can't|won't)\b/gi,'not')
  const tokens=words(normalizedClause.replace(toolIds(),' '))
  for(const match of normalizedClause.matchAll(toolIds())){
   const before=words(normalizedClause.slice(0,match.index)).slice(-5)
   if(before.some(t=>['not','never','avoid','without','no','nahin','nahi','mat','نہیں','نہ','مت','नहीं','मत'].includes(t))&&!before.some(t=>['but','instead','only'].includes(t)))negatedExact.add(match[0].toUpperCase())
  }
  const no=(v:string)=>['not','never','without','avoid','no','nahin','nahi','mat','na','نہیں','نہ','مت','नहीं','मत','ना'].includes(v)
  for(let i=0;i<tokens.length;i++){
   const act=canonical(tokens[i]);if(!ACTIONS.has(act))continue
   const prior=tokens.slice(Math.max(0,i-3),i),next=tokens.slice(i+1,i+3)
   const afterNeg=next.some(v=>['nahin','nahi','mat','na','نہیں','نہ','مت','नहीं','मत','ना'].includes(v))
   const beforeNeg=prior.some(no)&&!prior.some(v=>['but','instead','only'].includes(v))
   if(beforeNeg||afterNeg)negated.add(act);else positive.add(act)
  }
 }
 for(const v of positive)negated.delete(v)
 for(const v of negated)terms.delete(v)
 return {exact:new Set(message.toUpperCase().match(toolIds())??[]),terms,actions:new Set([...terms].filter(t=>ACTIONS.has(t))),negated,negatedExact,literal}
}
export function toolRelevance(tool:RankedTool,query:RetrievalQuery):number {
 const rawName=words(tool.name),name=new Set(rawName.map(canonical)),description=features(tool.description??'',200)
 const verbs=new Set([...name].filter(t=>ACTIONS.has(t)))
 if(query.negatedExact.has(tool.name.toUpperCase())||[...verbs].some(v=>query.negated.has(v)))return 0
 if(query.exact.has(tool.name.toUpperCase()))return 10000
 const entities=[...query.terms].filter(t=>!ACTIONS.has(t))
 const matches=entities.filter(t=>name.has(t)).length
 const detail=entities.filter(t=>!name.has(t)&&description.has(t)).length
 const exactAction=[...query.actions].filter(t=>verbs.has(t)).length
 const relatedRead=[...query.actions].some(t=>READS.has(t))&&[...verbs].some(t=>READS.has(t))
 const relatedCreate=query.actions.has('schedule')&&(verbs.has('create')||verbs.has('schedule'))
 const relatedSchedule=query.actions.has('create')&&verbs.has('schedule')
 const primary=exactAction?22*Math.min(exactAction,2):relatedRead?5:relatedCreate||relatedSchedule?10:0
 // Unmatched entity description still provides recall, but never overwhelms an exact action/entity pair.
 const object=matches*10+Math.min(detail,6)*1.2+Math.min(4,matches*matches)
 let score=primary+object
 if(query.actions.size&&!primary&&verbs.size)score-=12
 if([...verbs].some(v=>DANGEROUS.has(v)&&!query.actions.has(v)))score-=24
 if(!matches&&!detail&&query.terms.size>query.actions.size)score-=6
 // Preserve explicit specialized query words even where names have multiple verbs.
 for(const v of rawName)if(query.literal.has(v)&&!ACTIONS.has(canonical(v)))score+=2
 return Math.max(0,score)
}
export function rankTools<T extends RankedTool>(tools:readonly T[],message:string):{tool:T;score:number}[]{
 const query=prepareToolQuery(message)
 const global=tools.map(tool=>({tool,score:toolRelevance(tool,query)})).sort((a,b)=>b.score-a.score||a.tool.name.localeCompare(b.tool.name))
 const clauses=message.split(/\b(?:and then|then|afterwards|followed by|phir|uske baad)\b|(?:फिर|उसके बाद|پھر|اس کے بعد)/giu).map(prepareToolQuery).filter(q=>q.actions.size&&q.terms.size>q.actions.size).slice(0,6)
 if(clauses.length<2||query.exact.size)return global
 // Interleave shortlists by positive clause, using globally negated actions as an additional exclusion.
 const byClause=clauses.map(q=>tools.map(tool=>({tool,score:toolRelevance(tool,{...q,negated:new Set([...q.negated,...query.negated])})})).filter(r=>r.score>0).sort((a,b)=>b.score-a.score||a.tool.name.localeCompare(b.tool.name)))
 const seen=new Set<T>(),out:typeof global=[]
 for(let i=0;i<Math.max(1,Math.floor(12/clauses.length));i++)for(const list of byClause){const next=list.find(r=>!seen.has(r.tool));if(next){seen.add(next.tool);out.push(next)}}
 return [...out,...global.filter(r=>!seen.has(r.tool))]
}

/** Bounded initial descriptors per selected provider; the user may pick up to eight. */
export const initialToolLimit=(selectedProviderCount:number):number=>Math.max(1,Math.floor(40/Math.max(1,selectedProviderCount)))
