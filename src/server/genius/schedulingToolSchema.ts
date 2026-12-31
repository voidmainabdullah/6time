/** Scheduling-only validation, independent of mail tools. Provider schema validation still runs first.
 * We never infer provider availability or auto-select a timezone. Inputs with an offset or explicitly named timezone
 * are accepted; provider-specific identifiers and business-hour legality remain upstream validation.
 */
type Obj=Record<string,unknown>
const object=(v:unknown):v is Obj=>!!v&&typeof v==='object'&&!Array.isArray(v)
const datePart=/^(\d{4})-(\d{2})-(\d{2})$/
export function validCalendarDate(s:string):boolean{
  const m=datePart.exec(s)
  if(!m)return false
  const year=Number(m[1]),month=Number(m[2]),day=Number(m[3])
  const leap=year%4===0&&(year%100!==0||year%400===0)
  return month>=1&&month<=12&&day>=1&&day<=(month===2?(leap?29:28):[4,6,9,11].includes(month)?30:31)
}
// ISO timestamps with optional local clock and fractional seconds; reject rollover and invalid offsets.
const timestamp=/^(\d{4}-\d{2}-\d{2})[Tt ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?([Zz]|[+-]\d{2}:?\d{2})?$/
export function validCalendarTimestamp(s:string,requireOffset=false):boolean{
  const m=timestamp.exec(s)
  if(!m||!validCalendarDate(m[1])||Number(m[2])>23||Number(m[3])>59||(m[4]!==undefined&&Number(m[4])>59))return false
  const offset=m[6]
  if(requireOffset&&!offset)return false
  if(offset&&offset.toUpperCase()!=='Z'){
    const nums=offset.slice(1).replace(':','')
    if(Number(nums.slice(0,2))>23||Number(nums.slice(2))>59)return false
  }
  return true
}
export function validCalendarTime(s:string):boolean{
  return validCalendarTimestamp('2000-01-01T'+s)
}
function validTimeZone(value:string,provider:string):boolean{
  const offset=/^(?:UTC|GMT)?[+-](\d{2}):?(\d{2})$/i.exec(value)
  if(offset)return Number(offset[1])<=23&&Number(offset[2])<=59
  try{new Intl.DateTimeFormat('en',{timeZone:value}).format();return true}catch{}
  // Microsoft Graph accepts Windows timezone names. Validate the shape here, not a guessed mapping.
  return provider==='microsoft_bookings'&&/^[A-Za-z][A-Za-z0-9 ._()+'-]{1,75}(?:Standard Time|Daylight Time)$/.test(value)
}
const tzKey=(k:string)=>/^(timezone|time_zone|time-zone|timeZone|userTimeZone|user_time_zone|inviteeTimezone)$/i.test(k)
const clockKey=(k:string)=>/^(start|end|startTime|endTime|start_date_time|end_date_time|start_time|end_time|start_at|end_at|starts_at|ends_at|startAt|endAt|startsAt|endsAt|start_datetime|end_datetime|startDateTime|endDateTime|dateTime|datetime|timeMin|timeMax|min_start_time|max_start_time|scheduledAt|scheduled_at|date_time|startDate|endDate|start_date|end_date|date)$/i.test(k)
const pairs=[['start','end'],['startTime','endTime'],['start_time','end_time'],['start_at','end_at'],['starts_at','ends_at'],['startAt','endAt'],['startsAt','endsAt'],['start_datetime','end_datetime'],['startDateTime','endDateTime'],['start_date_time','end_date_time'],['timeMin','timeMax'],['min_start_time','max_start_time']]
function directTime(v:unknown):string|undefined{
  if(typeof v==='string')return v
  if(object(v)&&typeof v.dateTime==='string')return v.dateTime
  if(object(v)&&typeof v.date==='string')return v.date
  return undefined
}
const offsetPresent=(s:string)=>!!timestamp.exec(s)?.[6]
function zoneOf(v:unknown):string|undefined{
  if(object(v))for(const [k,x]of Object.entries(v))if(tzKey(k)&&typeof x==='string')return x
  return undefined
}
export function schedulingInputErrors(provider:string,args:unknown):string[]{
  const errors:string[]=[]
  let visited=0
  const walk=(v:unknown,path:string,zone?:string)=>{
    if(++visited>2400||errors.length>=8)return
    if(Array.isArray(v)){v.forEach((x,i)=>walk(x,path+'['+i+']',zone));return}
    if(!object(v))return
    const ownZone=zoneOf(v)??zone
    for(const [k,x]of Object.entries(v)){
      if(tzKey(k)&&typeof x==='string'&&!validTimeZone(x,provider))errors.push(path+'.'+k+': choose a valid calendar timezone')
      // Validate strings clearly shaped as dates/timestamps in real scheduling fields.
      // Leave other provider-specific values (e.g. HH:mm business-hours slots) to the actual schema.
      if(clockKey(k)&&typeof x==='string'&&/^\d{4}-\d{2}-\d{2}/.test(x)){
        if(datePart.test(x)){if(!validCalendarDate(x))errors.push(path+'.'+k+': invalid calendar date')}
        else if(!validCalendarTimestamp(x))errors.push(path+'.'+k+': invalid ISO date/time')
        else if(!offsetPresent(x)&&!ownZone)errors.push(path+'.'+k+': supply a timezone or UTC offset for local date/time')
      }
      if(object(x)||Array.isArray(x))walk(x,path+'.'+k,ownZone)
    }
    for(const [a,b]of pairs){
      const start=directTime(v[a]),end=directTime(v[b])
      if(!start||!end)continue
      const startStamp=validCalendarTimestamp(start),endStamp=validCalendarTimestamp(end)
      if(startStamp&&endStamp){
        const aOffset=offsetPresent(start),bOffset=offsetPresent(end)
        // For local clock pairs compare only if their explicitly named zone agrees; don't infer DST offsets.
        const az=zoneOf(v[a])??ownZone,bz=zoneOf(v[b])??ownZone
        if((aOffset&&bOffset)||(!aOffset&&!bOffset&&az&&az===bz)){
          const toNumber=(x:string)=>Date.parse((offsetPresent(x)?x:x+'Z').replace(' ','T'))
          const st=toNumber(start),en=toNumber(end)
          if(Number.isFinite(st)&&Number.isFinite(en)&&en<=st)errors.push(path+'.'+b+': end must be after start')
        }
      }else if(validCalendarDate(start)&&validCalendarDate(end)&&end<start)errors.push(path+'.'+b+': end date must not be before start date')
    }
  }
  walk(args,'arguments')
  return errors.slice(0,8)
}
