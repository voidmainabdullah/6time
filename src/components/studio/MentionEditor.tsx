import { useLayoutEffect, useRef, type ClipboardEvent, type KeyboardEvent, type RefObject } from 'react'
import { brandLogoPath } from '#/components/integrations/BrandLogo'
import { mentionClass, mentionParts } from './MentionText'

/** Atomic visual spans serialize to their exact @slug. No HTML from a message is ever inserted. */
export function editorText(node: Node): string {
  if (node.nodeType === 3) return (node.textContent ?? '').replace(/\u00a0/g,' ')
  if (node instanceof HTMLElement) {
    if (node.dataset.mention) return node.dataset.mention
    if (node.tagName === 'BR') return '\n'
  }
  if(node instanceof HTMLElement&&node.childNodes.length===1&&node.firstChild instanceof HTMLElement&&node.firstChild.tagName==='BR')return ''
  return Array.from(node.childNodes).map((child,i) => {
    const prefix = i > 0 && child instanceof HTMLElement && /^(DIV|P)$/.test(child.tagName) ? '\n' : ''
    return prefix + editorText(child)
  }).join('')
}
function offset(root: HTMLElement, node: Node, at:number) {
  const r=document.createRange()
  r.selectNodeContents(root)
  r.setEnd(node,at)
  return editorText(r.cloneContents()).length
}
export function editorSelection(root: HTMLElement): [number,number] {
  const s=window.getSelection()
  if(!s?.rangeCount || !root.contains(s.anchorNode) || !root.contains(s.focusNode)) return [editorText(root).length,editorText(root).length]
  const r=s.getRangeAt(0)
  return [offset(root,r.startContainer,r.startOffset),offset(root,r.endContainer,r.endOffset)]
}
function position(root:HTMLElement,n:number): [Node,number] {
  let remaining=n
  for(let i=0;i<root.childNodes.length;i++){
    const child=root.childNodes[i], length=editorText(child).length
    if(remaining<=length){
      if(child.nodeType===3)return [child,Math.max(0,remaining)]
      return [root,remaining===0?i:i+1]
    }
    remaining-=length
  }
  return [root,root.childNodes.length]
}
export function setEditorSelection(root:HTMLElement,start:number,end=start){
  const a=position(root,start),b=position(root,end),r=document.createRange()
  r.setStart(...a);r.setEnd(...b)
  const s=window.getSelection();s?.removeAllRanges();s?.addRange(r)
}
function draw(root:HTMLElement,text:string){
  const fragment=document.createDocumentFragment()
  for(const part of mentionParts(text,true)){
    if(!part.slug){fragment.append(document.createTextNode(part.text));continue}
    const token=document.createElement('span')
    token.className=mentionClass;token.dataset.mention=part.text;token.contentEditable='false';token.title=part.text
    const src=brandLogoPath(part.slug)
    if(src){const img=document.createElement('img');img.src=src;img.alt='';img.width=14;img.height=14;token.append(img)}
    token.append(document.createTextNode(part.name!));fragment.append(token)
  }
  root.replaceChildren(fragment)
}

interface Props {
  editorRef:RefObject<HTMLDivElement|null>; text:string; onChange:(text:string,cursor:number)=>void; onCursor:(cursor:number)=>void;
  onKeyDown:(e:KeyboardEvent<HTMLDivElement>)=>void; onPasteFiles:(e:ClipboardEvent<HTMLDivElement>)=>boolean;
  placeholder:string; className:string; maxLength:number
}
export function MentionEditor({editorRef,text,onChange,onCursor,onKeyDown,onPasteFiles,placeholder,className,maxLength}:Props){
  const composing=useRef(false)
  useLayoutEffect(()=>{
    const el=editorRef.current;if(!el||composing.current)return
    const raw=editorText(el), expected=mentionParts(text,true).filter(p=>p.slug).map(p=>p.text)
    const actual=Array.from(el.querySelectorAll<HTMLElement>('[data-mention]')).map(p=>p.dataset.mention)
    if(raw===text && JSON.stringify(actual)===JSON.stringify(expected) && !el.querySelector('br,div,p'))return
    const focused=document.activeElement===el
    const [start,end]=focused?editorSelection(el):[text.length,text.length]
    draw(el,text)
    if(focused)setEditorSelection(el,Math.min(start,text.length),Math.min(end,text.length))
  },[text,editorRef])
  const sync=()=>{
    const el=editorRef.current;if(!el||composing.current)return
    const raw=editorText(el), [cursor]=editorSelection(el)
    if(raw.length>maxLength){draw(el,raw.slice(0,maxLength));setEditorSelection(el,Math.min(cursor,maxLength))}
    onChange(raw.slice(0,maxLength),Math.min(cursor,maxLength))
  }
  const insert=(value:string)=>{
    const el=editorRef.current;if(!el)return
    const raw=editorText(el),[start,end]=editorSelection(el)
    const next=raw.slice(0,start)+value.slice(0,Math.max(0,maxLength-raw.length+end-start))+raw.slice(end)
    const cursor=Math.min(start+value.length,maxLength)
    draw(el,next);setEditorSelection(el,cursor);onChange(next,cursor)
  }
  const updateCursor=()=>{const el=editorRef.current;if(el)onCursor(editorSelection(el)[0])}
  return <div ref={editorRef} id="studio-request" role="textbox" aria-label="Message to Genius Studio" aria-multiline="true" contentEditable suppressContentEditableWarning spellCheck data-placeholder={placeholder}
    className={className+' genius-mention-editor'} onInput={sync} onCompositionStart={()=>{composing.current=true}} onCompositionEnd={()=>{composing.current=false;sync()}} onKeyUp={updateCursor} onClick={updateCursor}
    onKeyDown={e=>{if(composing.current||e.nativeEvent.isComposing)return;onKeyDown(e);if(!e.defaultPrevented&&e.key==='Enter'){e.preventDefault();insert('\n')}}}
    onPaste={e=>{if(onPasteFiles(e))return;e.preventDefault();insert(e.clipboardData.getData('text/plain'))}}
    onDrop={e=>{if(!e.dataTransfer.files.length){e.preventDefault();insert(e.dataTransfer.getData('text/plain'))}}}
    onCopy={e=>{const el=editorRef.current;if(!el)return;const [a,b]=editorSelection(el);if(a!==b){e.preventDefault();e.clipboardData.setData('text/plain',editorText(el).slice(a,b))}}}
    onCut={e=>{const el=editorRef.current;if(!el)return;const [a,b]=editorSelection(el);if(a!==b){e.preventDefault();e.clipboardData.setData('text/plain',editorText(el).slice(a,b));insert('')}}}/>
}
