import { apps } from '#/genius/integrations'
import { brandLogoPath } from '#/components/integrations/BrandLogo'

const catalog = new Map(apps.map(a => [a.slug, a.name]))
export type MentionPart = { text: string; slug?: string; name?: string }

/** Only exact catalog handles at a word boundary become visual tokens. The stored prompt stays canonical. */
export function mentionParts(text: string, unfinished = false): MentionPart[] {
  const parts: MentionPart[] = []
  let end = 0
  for (const match of text.matchAll(/(^|\s)(@[A-Za-z0-9_]+)(?=$|[\s.,!?;:)\]}])/g)) {
    const raw = match[2], slug = raw.slice(1).toLowerCase(), name = catalog.get(slug)
    const start = match.index! + match[1].length
    if (!name || unfinished && start + raw.length === text.length) continue
    if (start > end) parts.push({ text: text.slice(end, start) })
    parts.push({ text: raw, slug, name })
    end = start + raw.length
  }
  if (end < text.length) parts.push({text:text.slice(end)})
  return parts
}
export const mentionClass = 'genius-mention'

export function MentionText({text}: {text:string}) {
  return <>{mentionParts(text).map((part,i)=>part.slug ?
    <span key={i} className={mentionClass} title={part.text} data-mention={part.text}>
      <img src={brandLogoPath(part.slug)} alt="" width={14} height={14}/>{part.name}
    </span> : <span key={i}>{part.text}</span>)}</>
}
