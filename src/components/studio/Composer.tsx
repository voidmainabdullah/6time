import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ArrowUp, Mic, MousePointerClick, Plus, Square, X, Zap, Upload } from 'lucide-react'
import { selectionKey } from '#/genius/selection'
import { chipLabel, useStudioSelection } from '#/stores/studioSelectionStore'
import { useStudioLayout } from '#/stores/studioLayoutStore'
import { toast } from '#/utils/toast'
import { ACCEPT_ATTR, KIND_LABEL, isVisionKind, validateUpload } from '#/files/kinds'
import type { Extraction } from '#/files/types'
import { quoteFile, type ChatFileRef } from '#/genius/threads/files'
import { api, ApiFailure } from '#/lib/api'
import { CostHint } from './CostHint'
import { cn } from '#/utils/id'
import { BrandLogo } from '#/components/integrations/BrandLogo'
import { Popover, Menu } from '#/components/ui/Popover'
import { AccessModeSelect, type AccessControl } from './AccessMode'
import { useDictation } from '#/hooks/useDictation'
import { MODES, SUGGESTIONS, type LandingMode } from './landingData'
import { useModuleStore } from '#/stores/moduleStore'
import { useChatStatus } from '#/stores/chatStatusStore'
import { useAuthStore } from '#/genius/auth/authStore'
import { useWorkspaceStore } from '#/stores/workspaceStore'
import { apps as appCatalog } from '#/genius/integrations'
import { MentionEditor, setEditorSelection } from './MentionEditor'
import { Skeleton } from '#/components/ui/misc'
import { Paperclip, Search, Blocks } from 'lucide-react'

const MAX_CHARS = 40000
const MAX_FILE_CHARS = 20000
const MAX_FILES = 4
const ATTACH_HINT = 'Attach a file: PDF, Word, Excel, CSV, text, JSON, XML, PowerPoint or an image'
const PLAIN = new Set(['txt', 'csv', 'json'])

/** `text`: what Genius reads of it. `file`: the original, stored with the chat when the message is sent */
interface Attachment { name: string; text: string; file: File }

export const focusComposer = () => document.getElementById('studio-request')?.focus()

/**
 * The message box. It is the same box on the Genius page and in the floating panel: the unsent text lives in the layout
 * store, so it survives switching between them and keeps its place while the AI works. Enter sends, Shift+Enter starts a
 * new line, and the box grows with what is typed. While a task runs the Send button becomes Stop (typing stays possible).
 * `hero` is the large first-screen version with the larger neutral composer.
 */
export function Composer({ onSend, onCancel, running, disabled, seed, onSeedUsed, hero, placeholder, mode = 'ask', access }: { access?: AccessControl; hero?: boolean; mode?: LandingMode; onSend: (text: string, files?: ChatFileRef[]) => void; onCancel: () => void; running: boolean; disabled?: boolean; seed?: string; onSeedUsed?: () => void; placeholder?: string }) {
  const text = useStudioLayout((s) => s.draft)
  const setText = useStudioLayout((s) => s.setDraft)
  const [files, setFiles] = useState<Attachment[]>([])
  const ref = useRef<HTMLDivElement | null>(null)
  const [cursor,setCursor]=useState<number|null>(null)
  const restoreCursor=useRef<number|null>(null)
  const atCursor=cursor===null?text.length:Math.min(cursor,text.length)
  const before=text.slice(0,atCursor)
  const replaceDraft=(next:string,at:number)=>{restoreCursor.current=at;setCursor(at);setText(next);ref.current?.focus()}
  useLayoutEffect(()=>{if(restoreCursor.current!==null && ref.current){setEditorSelection(ref.current,restoreCursor.current);restoreCursor.current=null}},[text])
  // what was pointed at in the preview: chips above the box; adding one puts the cursor here so the person can say what to change
  const chips = useStudioSelection((s) => s.chips)
  const removeChip = useStudioSelection((s) => s.remove)
  const addedAt = useStudioSelection((s) => s.addedAt)
  const seenAdd = useRef(addedAt)
  useEffect(() => {
    if (addedAt !== seenAdd.current) {
      seenAdd.current = addedAt
      ref.current?.focus()
    }
  }, [addedAt])
  const pick = useRef<HTMLInputElement | null>(null)
  const [dragging,setDragging] = useState(false)
  const dragDepth=useRef(0)
  const attaching=useRef(false)
  // typing "/" lists this space's modules; picking one writes /Module_Name so the AI knows where the data goes
  const modules = useModuleStore((s) => s.modules)
  const currentWs = useWorkspaceStore((s) => s.currentId)
  const [slashIx, setSlashIx] = useState(0)
  const slash = /(^|\s)\/([A-Za-z0-9_.-]*)$/.exec(before)
  const slashOptions = slash
    ? modules.filter((m) => m.workspaceId === currentWs && !m.archived && !m.system && m.name.toLowerCase().replace(/[^a-z0-9]+/g, '').includes(slash[2].toLowerCase().replace(/[^a-z0-9]+/g, ''))).slice(0, 8)
    : []
  const pickModule = (name: string) => {
    if (!slash) return
    const handle = name.trim().replace(/[^A-Za-z0-9]+/g, '_').replace(/^_|_$/g, '')
    const prefix=`${before.slice(0,before.length-slash[0].length)}${slash[1]}/${handle} `
    replaceDraft(prefix+text.slice(atCursor),prefix.length)
    setSlashIx(0)
    ref.current?.focus()
  }
  // Discovery is scoped to the signed-in account and workspace. Catalog mentions remain usable
  // even when disconnected: Genius will check authorization and offer its normal Connect card.
  const userId=useAuthStore(s=>s.userId)
  const scope=JSON.stringify([userId,currentWs])
  const [connected,setConnected]=useState<{scope:string;slugs:string[];error?:boolean}>()
  const [retry,setRetry]=useState(0)
  const [plusOpen,setPlusOpen]=useState(false)
  const [appQuery,setAppQuery]=useState('')
  const [atIx,setAtIx]=useState(0)
  const at=/(^|\s)@([A-Za-z0-9_]*)$/.exec(before)
  const requesting=!!at||plusOpen
  const current=connected?.scope===scope?connected:undefined
  useEffect(()=>{
    if(!requesting||!currentWs)return
    let live=true
    api<{accounts:{slug:string;status:string}[]}>('/api/integrations/genius',{method:'POST',body:{workspaceId:currentWs,op:'list'}})
      .then(r=>live&&setConnected({scope,slugs:[...new Set(r.accounts.filter(a=>a.status==='ACTIVE').map(a=>a.slug))]}))
      .catch(()=>live&&setConnected({scope,slugs:[],error:true}))
    return()=>{live=false}
  },[requesting,scope,currentWs,retry])
  const matching=(query:string)=>appCatalog.filter(a=>(a.slug+a.name).toLowerCase().replace(/[^a-z0-9]/g,'').includes(query.toLowerCase().replace(/[^a-z0-9]/g,''))).sort((a,b)=>Number(current?.slugs.includes(b.slug)??false)-Number(current?.slugs.includes(a.slug)??false)).slice(0,8)
  const atOptions=at?matching(at[2]):[]
  const pickApp=(slug:string,fromMenu=false)=>{
    if(!at&&!fromMenu)return
    const prefix=at?before.slice(0,before.length-at[0].length)+at[1]:before+(before&&!/\s$/.test(before)?' ':'')
    const next=prefix+'@'+slug+' '
    replaceDraft(next+text.slice(atCursor),next.length)
    setAtIx(0)
  }
  useEffect(() => {
    if (seed) {
      setCursor(null)
      setText(seed)
      onSeedUsed?.()
      ref.current?.focus()
    }
  }, [seed, onSeedUsed, setText])
  const dictationThread = useChatStatus((s) => currentWs ? s.threads[currentWs]?.id : undefined)
  const dictationUser = useAuthStore((s) => s.userId)
  const dictation = useDictation((t) => setText((useStudioLayout.getState().draft ? useStudioLayout.getState().draft + ' ' : '') + t), JSON.stringify([dictationUser, currentWs, dictationThread]))
  const modeInfo = MODES.find((m) => m.id === mode) ?? MODES[0]
  /** what is happening with a file right now; nothing is sent meanwhile */
  const [filing, setFiling] = useState('')
  const canSend = (text.trim().length > 0 || files.length > 0) && !running && !disabled && !filing && !dictation.busy
  const send = async () => {
    if (!canSend) return
    // attached text goes to the AI after what was typed, marked as the content of a file
    const full = [text.trim(), ...files.map((f) => quoteFile(f.name, f.text))].filter(Boolean).join('\n\n')
    if (full.length > MAX_CHARS) {
      toast.error('That message is too long', 'Send it in smaller parts. Nothing was cut off.')
      return
    }
    let refs: ChatFileRef[] | undefined
    if (files.length && currentWs) {
      setFiling('Storing the original…')
      try {
        const kept = await (await import('#/genius/service/chatFiles')).keepOriginals(currentWs, files.map((f) => f.file))
        // another chat, workspace or account is on screen now: the message stays in the box instead of going to the wrong place
        if (kept.moved) return
        refs = kept.files
        for (const f of kept.failed) toast.error(`The original of ${f.name} was not stored`, `${f.why} Your message was sent with the text of the file.`)
      } finally { setFiling('') }
    }
    onSend(full, refs)
    setText('')
    setCursor(null)
    setFiles([])
  }
  const attach = async (list: FileList | null) => {
    if (!list || attaching.current) return
    attaching.current=true
    try {
    let room = MAX_FILES - files.length
    for (const f of Array.from(list)) {
      if (room <= 0) { toast.error('Too many files', `You can attach up to ${MAX_FILES} files to one message.`); break }
      const v = validateUpload(f)
      if (!v.ok) { toast.error('That file cannot be attached', v.message); continue }
      setFiling(`Reading ${f.name}…`)
      try {
        let t: string
        if (isVisionKind(v.kind)) t = `(${KIND_LABEL[v.kind]}, stored with this chat. Its content was not read.)`
        else if (PLAIN.has(v.kind) && f.size <= 400_000) {
          t = await f.text()
          if (t.includes('\u0000')) { toast.error('That file cannot be read', `${f.name} does not look like a text file.`); continue }
        } else {
          const form = new FormData()
          form.append('file', f, f.name)
          t = (await api<{ extraction: Extraction }>('/api/attachments', { form })).extraction.text
        }
        if (t.length > MAX_FILE_CHARS) {
          t = `${t.slice(0, MAX_FILE_CHARS)}\n(Only the first ${MAX_FILE_CHARS.toLocaleString('en-US')} of ${t.length.toLocaleString('en-US')} characters were read.)`
          toast.info(`${f.name} is long`, `Genius reads its first ${MAX_FILE_CHARS.toLocaleString('en-US')} characters. The original is stored whole.`)
        }
        room--
        setFiles((p) => [...p, { name: f.name, text: t, file: f }])
      } catch (e) { toast.error('That file cannot be read', e instanceof ApiFailure ? e.message : 'Please try again.') } finally { setFiling('') }
    }
    } finally { attaching.current=false; if (pick.current) pick.current.value = '' }
  }

  const box = (
    <div
      data-testid="genius-composer"
      className={cn('genius-composer relative flex flex-col border', hero ? 'rounded-[28px] px-4 pt-4 pb-3 sm:px-5' : 'rounded-[24px] px-3.5 pt-3.5 pb-2.5')}
      onDragEnter={(e)=>{if(Array.from(e.dataTransfer.types).includes('Files')){e.preventDefault();dragDepth.current++;setDragging(true)}}}
      onDragOver={(e)=>{if(Array.from(e.dataTransfer.types).includes('Files')){e.preventDefault();e.dataTransfer.dropEffect='copy'}}}
      onDragLeave={()=>{dragDepth.current=Math.max(0,dragDepth.current-1);if(!dragDepth.current)setDragging(false)}}
      onDrop={(e)=>{if(!e.dataTransfer.files.length)return;e.preventDefault();dragDepth.current=0;setDragging(false);if(!filing&&!disabled)void attach(e.dataTransfer.files)}}
    >
      {dragging&&<div role="status" className="genius-drop-target pointer-events-none absolute inset-1.5 z-30 flex flex-col items-center justify-center gap-2 rounded-[20px] border-2 border-dashed border-[#2B7FFF] text-center">
        <Upload size={24} className="text-[#155DFC] dark:text-[#8AB6FF]" />
        <p className="text-sm font-semibold text-fg">Drop files here</p>
        <p className="text-xs text-muted">Documents, spreadsheets and images</p>
      </div>}
      {chips.length > 0 && (
        <ul className="mb-2 flex flex-wrap gap-1.5" aria-label="Pointed at in the preview" data-testid="selection-chips">
          {chips.map((c) => (
            <li key={selectionKey(c)} className="flex max-w-full items-center gap-1 rounded-md border border-[#3b82f6]/40 bg-[#3b82f6]/10 py-0.5 pr-1 pl-2 text-xs text-[#2563eb] dark:text-[#93c5fd]" title={c.text ?? c.label}>
              <MousePointerClick size={11} className="shrink-0" />
              <span className="truncate">{chipLabel(c)}</span>
              <button type="button" aria-label={`Remove ${chipLabel(c)}`} onClick={() => removeChip(selectionKey(c))} className="flex size-4 items-center justify-center rounded text-[#2563eb]/70 hover:bg-[#3b82f6]/20 hover:text-[#2563eb] dark:text-[#93c5fd]"><X size={11} /></button>
            </li>
          ))}
        </ul>
      )}
      {files.length > 0 && (
        <ul className="mb-2 flex flex-wrap gap-1.5" aria-label="Attached files">
          {files.map((f, i) => (
            <li key={`${f.name}-${i}`} className="flex max-w-full items-center gap-1 rounded-full bg-subtle py-0.5 pr-1 pl-2.5 text-xs">
              <span className="truncate">{f.name}</span>
              <button type="button" aria-label={`Remove ${f.name}`} onClick={() => setFiles((p) => p.filter((_, j) => j !== i))} className="flex size-4 items-center justify-center rounded-full text-muted hover:bg-line hover:text-fg"><X size={11} /></button>
            </li>
          ))}
        </ul>
      )}
      {filing && <p role="status" className="mb-2 text-[12px] text-muted">{filing}</p>}
      {slash && (
        <ul role="listbox" aria-label="Modules" data-testid="slash-modules" className="absolute right-3 bottom-full left-3 z-20 mb-2 max-h-56 overflow-y-auto rounded-xl border border-line bg-surface p-1 shadow-pop">
          {slashOptions.length === 0 ? (
            <li className="px-3 py-2 text-[13px] text-muted">No module matches “{slash[2]}”. Type / and pick one from the list.</li>
          ) : slashOptions.map((m, i) => (
            <li key={m.id} role="option" aria-selected={i === slashIx}>
              <button type="button" onMouseDown={(e) => { e.preventDefault(); pickModule(m.name) }} onMouseEnter={() => setSlashIx(i)} className={cn('flex w-full items-center gap-2 rounded-lg px-3 py-1.5 text-left text-[13px]', i === slashIx ? 'bg-subtle' : '')}>
                <span className="font-medium">/{m.name.trim().replace(/[^A-Za-z0-9]+/g, '_').replace(/^_|_$/g, '')}</span>
                <span className="text-muted">{m.fields.length} fields</span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {at && (
        <ul role="listbox" aria-label="Connected apps" data-testid="at-apps" className="absolute right-3 bottom-full left-3 z-20 mb-2 max-h-56 overflow-y-auto rounded-xl border border-line bg-surface p-1 shadow-pop">
          {atOptions.length===0?<li className="px-3 py-2 text-xs text-muted">No matching apps</li>:atOptions.map((a,i)=><li key={a.slug} role="option" aria-selected={i===atIx}>
            <button type="button" onMouseDown={e=>{e.preventDefault();pickApp(a.slug)}} onMouseEnter={()=>setAtIx(i)} onClick={e=>{if(e.detail===0)pickApp(a.slug)}} className={cn('flex w-full items-center gap-2 rounded-lg px-3 py-1.5 text-left text-[13px]',i===atIx?'bg-subtle':'')}>
              <BrandLogo brand={a.slug} size={22}/><span className="min-w-0 flex-1 truncate font-medium">{a.name}</span>
              {current&&!current.error&&<span title={current.slugs.includes(a.slug)?'Connected':'Not connected'} aria-label={current.slugs.includes(a.slug)?'Connected':'Not connected'} className={cn('size-1.5 rounded-full',current.slugs.includes(a.slug)?'bg-success':'bg-line-strong')}/>}
            </button></li>)}
          {!current&&currentWs&&<li className="px-3 py-2"><span role="status" className="sr-only">Loading connections</span><Skeleton className="h-2 w-20"/></li>}
          {current?.error&&<li className="px-3 py-1"><button type="button" className="text-xs text-link" onClick={()=>{setConnected(undefined);setRetry(n=>n+1)}}>Retry connections</button></li>}
        </ul>
      )}
      <MentionEditor editorRef={ref} text={text} maxLength={MAX_CHARS} onChange={(value,at)=>{setText(value);setCursor(at);setAtIx(0);setSlashIx(0)}} onCursor={setCursor}
        onPasteFiles={e=>{if(e.clipboardData.files.length&&!e.clipboardData.getData('text/plain')&&!filing){e.preventDefault();void attach(e.clipboardData.files);return true}return false}}
        onKeyDown={e=>{
          if(at){
            if(atOptions.length&&e.key==='ArrowDown'){e.preventDefault();setAtIx(i=>(i+1)%atOptions.length);return}
            if(atOptions.length&&e.key==='ArrowUp'){e.preventDefault();setAtIx(i=>(i-1+atOptions.length)%atOptions.length);return}
            if(atOptions.length&&(e.key==='Enter'||e.key==='Tab')){e.preventDefault();pickApp(atOptions[Math.min(atIx,atOptions.length-1)].slug);return}
            if(e.key==='Escape'){e.preventDefault();replaceDraft(before.slice(0,atCursor-at[2].length-1)+text.slice(atCursor),atCursor-at[2].length-1);return}
          }
          if(slashOptions.length){
            if(e.key==='ArrowDown'){e.preventDefault();setSlashIx(i=>(i+1)%slashOptions.length);return}
            if(e.key==='ArrowUp'){e.preventDefault();setSlashIx(i=>(i-1+slashOptions.length)%slashOptions.length);return}
            if(e.key==='Enter'||e.key==='Tab'){e.preventDefault();pickModule(slashOptions[Math.min(slashIx,slashOptions.length-1)].name);return}
            if(e.key==='Escape'){e.preventDefault();replaceDraft(before.slice(0,atCursor-slash![2].length-1)+text.slice(atCursor),atCursor-slash![2].length-1);return}
          }
          if(e.key==='Enter'&&!e.shiftKey){e.preventDefault();void send()}
        }}
        placeholder={placeholder??(hero?modeInfo.placeholder:'Ask a follow-up…')}
        className={cn('block w-full overflow-y-auto bg-transparent outline-none',hero?'max-h-56 min-h-[60px] text-[15px] leading-relaxed':'max-h-44 min-h-[44px] text-[14px] leading-relaxed')}/>
      <input ref={pick} type="file" accept={ACCEPT_ATTR} multiple className="sr-only" tabIndex={-1} aria-hidden onChange={(e) => void attach(e.target.files)} />
      <div className="mt-2.5 flex min-w-0 flex-wrap items-center gap-1.5" aria-label="Message controls">
        <Popover align="left" width={280} label="Attachments and apps" onOpenChange={setPlusOpen} trigger={({open,toggle,ref:r})=>{
          return <button ref={r} type="button" aria-label="Attachments and apps" aria-expanded={open} disabled={!!filing||disabled} onClick={()=>{setAppQuery('');toggle();if(!open)setRetry(n=>n+1)}} className="genius-composer-icon shrink-0"><Plus size={19}/></button>
        }}>
          {close=><div className="p-1.5">
            <button type="button" title={ATTACH_HINT} onClick={()=>{close();pick.current?.click()}} className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-sm hover:bg-subtle"><Paperclip size={16}/>Attach files &amp; documents</button>
            <div className="my-1.5 border-t border-line"/>
            <div className="flex items-center gap-2 px-2.5 py-1 text-xs font-medium text-muted"><Blocks size={14}/>Apps</div>
            <label className="m-1 flex items-center gap-2 rounded-md border border-line px-2 py-1.5 text-sm"><Search size={14}/><input aria-label="Search apps" placeholder="Search apps" value={appQuery} onChange={e=>setAppQuery(e.target.value)} className="w-full bg-transparent outline-none"/></label>
            <div className="max-h-56 overflow-auto">{matching(appQuery).map(a=><button key={a.slug} type="button" onClick={()=>{close();pickApp(a.slug,true)}} className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-sm hover:bg-subtle"><BrandLogo brand={a.slug} size={22}/><span className="flex-1 truncate">{a.name}</span>{current&&!current.error&&current.slugs.includes(a.slug)&&<span className="size-1.5 rounded-full bg-success" title="Connected"/>}</button>)}{!matching(appQuery).length&&<p className="p-2 text-xs text-muted">No matching apps</p>}</div>
            {!current&&currentWs&&<div className="px-2 py-1"><span role="status" className="sr-only">Loading connections</span><Skeleton className="h-2 w-20"/></div>}
            {current?.error&&<button type="button" onClick={()=>{setConnected(undefined);setRetry(n=>n+1)}} className="px-2 py-1 text-xs text-link">Retry connections</button>}
          </div>}
        </Popover>
        {access && <AccessModeSelect {...access} disabled={access.disabled || running || disabled || !!filing} />}
        {hero&&<Menu
          align="left" width={300}
          items={SUGGESTIONS[mode].map((t)=>({label:t,onClick:()=>{setText(t);ref.current?.focus()}}))}
          trigger={({toggle,ref:r})=><button ref={r} type="button" onClick={toggle} className="genius-composer-pill"><Zap size={14}/> <span>Skills</span></button>}
        />}
        <span className="min-w-0 flex-1"/>
        <div className="max-w-full shrink-0 text-xs"><CostHint /></div>
        <button type="button" aria-pressed={dictation.listening} aria-label={!dictation.supported?'Voice recording unavailable in this browser':dictation.listening?'Stop and transcribe':'Speak your request'} title={!dictation.supported?'Voice recording requires a supported browser and secure connection':dictation.listening?'Stop and transcribe':'Speak your request'} disabled={!dictation.supported || disabled || (dictation.busy && !dictation.listening)} onClick={dictation.toggle} className={cn('genius-composer-icon shrink-0',dictation.listening&&'!border-[#155DFC] !text-[#155DFC] dark:!text-[#8AB6FF]')}><Mic size={16}/></button>
        {running?<button type="button" aria-label="Stop" title="Stop" onClick={onCancel} className="genius-send-button"><Square size={13} fill="currentColor"/></button>:
        <button type="button" aria-label="Send" title="Send" onClick={()=>void send()} disabled={!canSend} className="genius-send-button"><ArrowUp size={19} strokeWidth={2.1}/></button>}
      </div>
      {(dictation.busy || dictation.error)&&<div className="mt-2 flex flex-wrap items-center gap-2 pl-1 text-xs text-muted" role="status">
        {dictation.listening?<><span className="size-2 rounded-full bg-[#2B7FFF] motion-safe:animate-pulse"/>Recording locally · {dictation.seconds}s <button type="button" onClick={dictation.toggle} className="font-medium text-link hover:underline">Stop &amp; transcribe (Deepgram)</button></>:dictation.phase==='starting'?'Waiting for microphone permission…':dictation.phase==='preparing'?'Preparing audio…':dictation.phase==='transcribing'?'Transcribing…':dictation.phase==='review'?<>Recording ready. <button type="button" onClick={dictation.transcribe} className="font-medium text-link hover:underline">Transcribe with Deepgram</button></>:null}
        {dictation.error&&<span role="alert">{dictation.error}</span>}
        {dictation.canRetry&&<button type="button" onClick={dictation.transcribe} className="font-medium text-link hover:underline">Retry transcription</button>}
        <button type="button" onClick={dictation.cancel} className="font-medium text-link hover:underline">{dictation.busy?'Cancel':'Dismiss'}</button>
      </div>}
    </div>
  )

  if (hero) return <div className="w-full">{box}</div>
  return <div className="px-3 pt-2 pb-3">{box}</div>
}
