import { normalizeMessage } from './speechAct'

/**
 * "Organize my workspace", "clean up my customers": a wish with no change in it. Planning one straight away means inventing it, so these
 * are answered with a read-only look at what is really there, and proposals to choose from.
 */
export type VagueGoal = { about: 'workspace' } | { about: 'records'; module: string } | { about: 'process' } | { about: 'dashboard' }

const WISH = '(?:organi[sz]e|clean ?up|cleanup|tidy(?: up)?|improve|optimi[sz]e|fix(?: up)?|better|enhance|upgrade|streamline|sort out|declutter|sahi|theek|thek|behtar|acha|saaf|manage)'
const START = new RegExp(`^(?:please |pls |plz |can you |could you |kindly )*(?:help me )?(?:to )?${WISH}\\s+(?:up\\s+)?(?:(?:my|our|the|all|this|whole|entire)\\s+)*(.+?)\\s*$`, 'u')
const MAKE = /^(?:please |pls |plz |can you |could you |kindly )*make\s+(?:(?:my|our|the|this)\s+)*(.+?)\s+(?:more |much |a lot |a bit )*(?:advanced|better|nicer|useful|powerful|professional|clean|cleaner|organi[sz]ed|modern|good)\s*$/u
const URDU = new RegExp(`^(?:please )?(?:(?:mer[aei]|hamar[aei]|apn[aei])\\s+)?(.+?)\\s+(?:ko\\s+)?${WISH}\\s+(?:kar ?do|karo|kardo|kar dein|karein|bana ?do|banao)\\s*$`, 'u')
/** a word that says what exactly to do makes it an instruction, not a wish */
const SPECIFIC = /\b(add|remove|delete|create|rename|merge|duplicate|move|change .* to|set|archive|by|with|where|called|named|widget|field|column|option|chart|kpi|email|phone)\b|["“:@\d]/u

export function vagueGoal(message: string): VagueGoal | null {
  const t = normalizeMessage(message).replace(/[.!?]+$/, '').trim()
  if (!t || t.length > 90 || SPECIFIC.test(t)) return null
  const what = (START.exec(t) ?? MAKE.exec(t) ?? URDU.exec(t))?.[1]?.trim()
  if (!what || what.split(' ').length > 5) return null
  if (/\bdashboards?\b/u.test(what)) return { about: 'dashboard' }
  if (/\b(?:sales|selling|deal|process|pipeline|funnel)\b/u.test(what) && /\b(?:process|pipeline|funnel|flow|sales)\b/u.test(what)) return { about: 'process' }
  if (/\b(?:workspace|crm|system|account|everything|setup|project|modules?|data)\b/u.test(what)) return { about: 'workspace' }
  return /^[\p{L}\p{N} _&-]{3,40}$/u.test(what) ? { about: 'records', module: what.replace(/\s+(?:list|records?|data|module)$/u, '') } : null
}
