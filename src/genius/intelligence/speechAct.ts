import { detectLanguage, type Language } from '../ai/multilingual'

/**
 * Speech act, capability and write authority of ONE user message, in English, Urdu script, Roman Urdu and Hinglish.
 *
 * This is the server-side half of the authority system: the conversation model may PROPOSE a capability request, but write
 * authority exists only when this analysis of the user's own words agrees that the message is a command to change something.
 * Questions, explanations, hypotheticals, recommendations, recalls and negated instructions never carry write authority,
 * whatever the model says. Deterministic: same message, same answer; no model call.
 */
export type SpeechAct = 'chat' | 'ask' | 'ask_how' | 'recommend' | 'command' | 'confirm' | 'reject' | 'amend' | 'supply_detail' | 'recall'
export type Capability = 'conversation' | 'intelligence' | 'knowledge' | 'memory' | 'builder' | 'operations' | 'automation' | 'integration'
/** What the turn needs: plain conversation, a live read, or a change that must go through the Action Engine. */
export type Route = 'conversation' | 'read' | 'write'

export interface SpeechAnalysis {
  act: SpeechAct
  capability: Capability
  route: Route
  /** true only for a command that would change CRM data, configuration or send something */
  writeIntent: boolean
  language: Language
  negated: boolean
  hypothetical: boolean
  polite: boolean
  /** the verb phrase in the user's own words that carries the instruction (evidence for a capability request) */
  evidence?: string
  /** a reference that needs the entity register ("it", "usko", "that record") */
  deictic: boolean
  signals: string[]
  normalized: string
}

// ---- normalisation -------------------------------------------------------------------------------------------------------

/** common Roman Urdu / Hinglish spellings -> one form; glued verb phrases split */
const TOKEN_MAP: Record<string, string> = {
  kr: 'kar', kro: 'karo', karo: 'karo', krna: 'karna', krni: 'karni', krdo: 'kar do', kardo: 'kar do', krdein: 'kar dein', kardein: 'kar dein', kardain: 'kar dein', krden: 'kar dein', karden: 'kar dein', kardijiye: 'kar dijiye', krdijiye: 'kar dijiye', krde: 'kar de', karde: 'kar de', kren: 'karen', karein: 'karen', krein: 'karen', karain: 'karen',
  banado: 'bana do', bnado: 'bana do', bna: 'bana', bnao: 'banao', banaao: 'banao', banadein: 'bana dein', bnadein: 'bana dein', banaden: 'bana dein', banaiye: 'banaiye', banayein: 'banayen', banaen: 'banayen',
  hatado: 'hata do', htado: 'hata do', htao: 'hatao', hata: 'hata', mitado: 'mita do', nikaldo: 'nikal do',
  bhejdo: 'bhej do', bhejo: 'bhejo', bhejdein: 'bhej dein', bhejden: 'bhej dein', bhjo: 'bhejo',
  dikhado: 'dikha do', dkhao: 'dikhao', dikhaao: 'dikhao', dikhaiye: 'dikhaiye', batado: 'bata do', btao: 'batao', bataiye: 'bataiye', btaiye: 'bataiye', batayein: 'bataiye',
  rakhdo: 'rakh do', rakhdein: 'rakh dein', badaldo: 'badal do', badlo: 'badlo', laga: 'laga', lagado: 'laga do', daaldo: 'daal do', daldo: 'daal do', joddo: 'jod do',
  nhi: 'nahi', nahin: 'nahi', nai: 'nahi', nahee: 'nahi', nahy: 'nahi', mt: 'mat',
  mjhe: 'mujhe', muje: 'mujhe', mje: 'mujhe', mujhay: 'mujhe', mujhko: 'mujhe',
  kese: 'kaise', kaisay: 'kaise', kesay: 'kaise', kaese: 'kaise', kia: 'kya', kyaa: 'kya', kiya: 'kya', kyu: 'kyun', kyon: 'kyun', kiun: 'kyun',
  chahye: 'chahiye', chaheye: 'chahiye', chahie: 'chahiye', chaiye: 'chahiye', chaiyе: 'chahiye', chahiay: 'chahiye',
  hy: 'hai', he: 'hai', hain: 'hain', hn: 'hain', skte: 'sakte', skta: 'sakta', sakty: 'sakte', dijye: 'dijiye', dejiye: 'dijiye',
  plz: 'please', pls: 'please', plzz: 'please', thx: 'thanks', ty: 'thanks', okk: 'ok', okay: 'ok', k: 'ok',
  han: 'haan', haa: 'haan', haanji: 'haan ji', hanji: 'haan ji', ha: 'haan', jee: 'ji', theek: 'theek', thik: 'theek', thek: 'theek',
  // Hindi in Devanagari: the instruction words only, so commands, questions and "मत" read the same as in Roman script (names stay as typed)
  'को': 'ko', 'का': 'ka', 'की': 'ki', 'के': 'ke', 'से': 'se', 'में': 'mein', 'पर': 'par', 'और': 'aur', 'साथ': 'sath', 'ठीक': 'theek', 'है': 'hai', 'हैं': 'hain', 'नया': 'naya', 'नई': 'nayi', 'कल': 'kal', 'आज': 'aaj', 'बजे': 'baje',
  'मत': 'mat', 'नहीं': 'nahi', 'न': 'na', 'क्या': 'kya', 'कैसे': 'kaise', 'क्यों': 'kyun', 'कब': 'kab', 'कौन': 'kaun', 'कितने': 'kitne', 'कितनी': 'kitni', 'अगर': 'agar', 'चाहिए': 'chahiye',
  'कर': 'kar', 'करो': 'karo', 'करें': 'karen', 'करना': 'karna', 'कीजिए': 'kar dijiye', 'दो': 'do', 'दें': 'dein', 'दीजिए': 'dijiye', 'दिया': 'diya', 'किया': 'kiya', 'भेजो': 'bhejo', 'भेज': 'bhej', 'भेजना': 'bhejna', 'भेजा': 'bheja', 'भेजें': 'bhej dein', 'भेजूं': 'bhejoon',
  'हटाओ': 'hatao', 'हटा': 'hata', 'जोड़ो': 'jodo', 'जोड़': 'jod', 'बनाओ': 'banao', 'बना': 'bana', 'बदलो': 'badlo', 'बदल': 'badal', 'रखो': 'rakho', 'रख': 'rakh', 'डालो': 'daalo', 'दिखाओ': 'dikhao', 'बताओ': 'batao',
  'ईमेल': 'email', 'मेल': 'mail', 'मीटिंग': 'meeting', 'स्टेज': 'stage', 'स्टेटस': 'status', 'लीड': 'lead', 'संपर्क': 'contact', 'कॉन्टैक्ट': 'contact', 'कंपनी': 'company', 'डील': 'deal', 'रिकॉर्ड': 'record', 'फोन': 'phone', 'नंबर': 'number', 'मॉड्यूल': 'module', 'फील्ड': 'field',
  'डिलीट': 'delete', 'अपडेट': 'update', 'ऐड': 'add', 'एड': 'add', 'लिंक': 'link', 'बुक': 'book', 'शेड्यूल': 'schedule', 'सेट': 'set', 'चेंज': 'change',
}
/**
 * Instruction words with two letters swapped or one left out ("cahnge", "udpate", "delte"): without the verb the sentence read as small talk
 * and the reply offered to do it instead of preparing it. Only these long verbs, never the last letter, and never a word that means
 * something else.
 */
// and the long names of records ("custmers"), so a question about them is not taken for a general one
for (const verb of ['change', 'update', 'delete', 'remove', 'create', 'rename', 'assign', 'archive', 'schedule', 'generate', 'customer', 'customers', 'contacts', 'companies', 'invoices']) {
  for (let i = 1; i < verb.length - 1; i++) for (const slip of [verb.slice(0, i) + verb[i + 1] + verb[i] + verb.slice(i + 2), verb.slice(0, i) + verb.slice(i + 1)]) if (slip !== verb && !['crate', 'chane'].includes(slip)) TOKEN_MAP[slip] ??= verb
}

const URDU = /[\u0600-\u06FF]/
const URDU_PUNCT = /[\u060C\u061F\u06D4]/g

export function normalizeMessage(text: string): string {
  const t = String(text ?? '')
    .replace(/[\u200B-\u200F\uFEFF]/g, '')
    .replace(/[’‘`]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/\u0964/g, ' . ')
    .replace(URDU_PUNCT, (m) => (m === '\u061F' ? ' ? ' : ' , '))
    .toLowerCase()
  return t
    .split(/(\s+|[,.!?;:()"]+)/)
    .map((tok) => TOKEN_MAP[tok] ?? tok)
    .join('')
    .replace(/\s+/g, ' ')
    .trim()
}

// ---- lexicons -------------------------------------------------------------------------------------------------------------

/** boundary-aware alternation that works for Latin and Arabic script alike */
const W = (alts: string) => new RegExp(`(?:^|[^\\p{L}\\p{N}_])(?:${alts})(?=$|[^\\p{L}\\p{N}_])`, 'u')

const GREETING = W("hi|hello|hey|hii+|salam|salaam|assalam ?o ?alaikum|assalamualaikum|aoa|namaste|good (morning|afternoon|evening|night)|السلام علیکم|سلام|آداب")
const THANKS = W("thanks|thank you|shukriya|shukria|dhanyavaad|dhanyawad|jazakallah|شکریہ|مہربانی")
const SMALLTALK = W("how are you|kya haal|kaise ho|kaisa hai|kaisi ho|kese ho|aap kaise|who are you|aap kaun|tum kaun|what's up|whats up|کیسے ہیں|کیا حال|آپ کون")

/** confirmation, rejection and amendment vocabulary (the turn gate uses these too) */
export const CONFIRM_WORDS = "yes|yeah|yep|yup|ya|ok|sure|confirm|confirmed|go ahead|go for it|do it|proceed|approve|approved|sounds good|looks good|lgtm|perfect|correct|right|absolutely|of course|please do|haan|haan ji|ji|ji haan|bilkul|zaroor|zarur|theek hai|sahi hai|kar do|kar dein|kar dijiye|karo|kar lo|kariye|kijiye|chalo|chalo theek hai|done|hmm ok|ہاں|جی|جی ہاں|ٹھیک ہے|بالکل|ضرور|کر دو|کر دیں|کریں|منظور|हाँ|हां|ठीक है"
export const REJECT_WORDS = "no|nope|nah|cancel|cancel it|stop|don't do it|dont do it|do not do it|don't|dont|do not|never mind|nevermind|not now|forget it|leave it|nahi|na|mat karo|mat kar|rehne do|rahne do|chhodo|chodo|chhod do|cancel karo|cancel kar do|ruk jao|ruko|band karo|bilkul nahi|منسوخ کر دیں|منسوخ کرو|منسوخ کریں|منسوخ|نہیں|نہ|رہنے دو|مت کرو|چھوڑو|नहीं|मत|mat"
export const AMEND_LINK = "but|however|except|lekin|magar|par|pr|bas|only|لیکن|مگر|البتہ"
export const AMEND_LEAD = "actually|instead|rather|on second thought|change it to|make it|use|balke|balki|darasal|asal mein|nahi balke|بلکہ|دراصل|اصل میں"

/** verbs that change something (English base forms; Roman Urdu / Hinglish / Urdu imperative phrases) */
const WRITE_EN = 'create|add|make|build|set ?up|generate|insert|update|change|edit|modify|rename|set|mark|move|assign|reassign|replace|delete|remove|erase|drop|archive|unarchive|deactivate|disable|enable|activate|turn on|turn off|switch on|switch off|send|email|mail|invite|schedule|book|reschedule|import|merge|link|connect|attach|log|save|put|fill in|close|convert|clear|apply|implement|configure|automate|restore|undo|revert|duplicate|copy|upload|notify|remind|tag|untag|increase|decrease|raise|lower|reset'
const WRITE_ROMAN =
  "le jao|le jaen|le jayen|shift karo|shift kar do|mein likho|me likho|mein likh do|bana do|bana de|bana dein|bana dijiye|banao|banaiye|banayen|banana|bnana|add kar do|add kar dein|add kar de|add karo|add karen|add karna|add kar dijiye|daal do|daalo|dalo|daal dein|jod do|jodo|shamil karo|shamil kar do|shamil karen|change kar do|change karo|change kar dein|change karen|change karna|change kar dijiye|badal do|badlo|badal dein|update kar do|update karo|update karen|update karna|update kar dein|edit karo|edit kar do|rename karo|rename kar do|hata do|hatao|hata dein|hata dijiye|delete kar do|delete karo|delete karen|delete karna|delete kar dein|delete kar dijiye|remove kar do|remove karo|mita do|mitao|nikal do|bhej do|bhejo|bhej dein|bhej dijiye|send kar do|send karo|send karna|send karen|send kar dein|schedule kar do|schedule karo|schedule karen|schedule karna|set kar do|set karo|set karen|set karna|rakh do|rakho|rakh dein|rakhen|rakhna|laga do|lagao|laga dein|mark kar do|mark karo|assign kar do|assign karo|import kar do|import karo|save kar do|save karo|likh do|bana lo|create kar do|create karo|create karen|create karna|on kar do|on karo|off kar do|off karo|chalu karo|chalu kar do|band kar do|enable kar do|enable karo|disable kar do|move kar do|move karo|merge kar do|link kar do|link karo|link kar dein|connect kar do|connect karo|book kar do|book karo|invite karo|invite bhejo|notify karo|yaad dilao|activate kar do|activate karo|kar do|kar dein|kar dijiye|kardo"
const WRITE_URDU = 'بنا دو|بنا دیں|بنائیں|بناؤ|بناو|شامل کریں|شامل کرو|شامل کر دو|شامل کر دیں|ڈال دو|ڈال دیں|ڈالیں|تبدیل کریں|تبدیل کرو|تبدیل کر دو|تبدیل کر دیں|بدل دو|بدل دیں|بدلیں|ہٹا دو|ہٹا دیں|ہٹائیں|ہٹاؤ|حذف کریں|حذف کرو|حذف کر دو|حذف کر دیں|مٹا دو|مٹا دیں|بھیج دو|بھیج دیں|بھیجیں|بھیجو|شیڈول کریں|شیڈول کرو|رکھ دو|رکھ دیں|رکھیں|رکھو|لگا دو|لگا دیں|لگائیں|اپ ?ڈیٹ کریں|اپ ?ڈیٹ کرو|ڈیلیٹ کریں|ڈیلیٹ کرو|ایڈ کریں|ایڈ کرو|کر دو|کر دیں|کر دیجیے|کیجیے|محفوظ کریں|درج کریں|آن کریں|بند کریں|فعال کریں|منتقل کریں'
const WRITE_RE = W(`${WRITE_EN}|${WRITE_ROMAN}|${WRITE_URDU}`)
const WRITE_EN_RE = W(WRITE_EN)
// Provider-scoped actions are not limited to CRM nouns. This vocabulary is enabled only
// for a catalogued app route, never for ordinary CRM/chat or untrusted tool output.
const EXTERNAL_VERBS = 'post|append|reply|forward|comment|publish|submit|cancel|complete|resolve|reopen|subscribe|unsubscribe|enroll|unenroll|approve|reject|accept|decline|archive|unarchive|trash|untrash|star|unstar|pin|unpin|label|unlabel|follow|unfollow|react|unreact|transition|snooze|unsnooze|mute|unmute|attach|detach|check in|check out|verify|validate|enrich|dial|call'
const EXTERNAL_WRITE = W(WRITE_EN+'|'+WRITE_ROMAN+'|'+WRITE_URDU+'|'+EXTERNAL_VERBS)
const EXTERNAL_EN = W(WRITE_EN+'|'+EXTERNAL_VERBS)
const EXTERNAL_NEG = new RegExp("\\b(?:don't|dont|do not|never|no need to|without|not yet|not now|avoid|stop)\\b[^.?!]{0,40}\\b(?:"+EXTERNAL_VERBS+")\\b",'u')
const EXTERNAL_HYPO = new RegExp("\\bif (?:i|we|you|someone|somebody) (?:'?)("+EXTERNAL_VERBS+")\\b",'u')
/** English verbs that are unambiguous instructions on their own; the rest ("make", "add", "set") need a CRM object */
const STRONG_EN = W('delete|remove|erase|rename|archive|unarchive|deactivate|reassign|assign|schedule|reschedule|import|merge|invite|email|automate|configure|notify|remind|undo|revert|restore|book|ڈیلیٹ|حذف')

const READ_RE = W("show|list|find|search|look up|lookup|pull up|display|fetch|get me|give me|count|filter|sort|open|dikhao|dikha do|dikhaiye|dikha dein|dikhayein|dikhayen|dikhaen|dikhana|batao|bata do|bataiye|bata dein|list karo|list kar do|dhoondo|dhundo|dhoondein|dhundein|dhoondhein|talash karo|nikalo|le ao|le aao|lao|gino|ginen|ginein|gin do|count karo|search karo|دکھاؤ|دکھاو|دکھائیں|دکھا دو|بتاؤ|بتائیں|بتا دو|تلاش کریں|تلاش کرو|فہرست|گنیں|گنو|لائیں")
const READ_START = /^(show|list|find|search|display|fetch|count|filter|sort|open|get me|give me|look up|pull up)\b/u
/** search verbs that are reads even without a CRM noun ("Sara ko dhoondo", "سارہ کو تلاش کریں") */
const SEARCH_RE = W("find|search|look up|lookup|dhoondo|dhundo|dhoondein|dhundein|dhoondhein|talash karo|search karo|تلاش کریں|تلاش کرو")
const QUANT_RE = W("how many|how much|kitne|kitni|kitna|kitnay|total|count of|number of|کتنے|کتنی|کتنا|کل مالیت|کل تعداد|مالیت")
/** words that compare with an amount */
const COMPARE_RE = W("above|over|more than|greater than|bigger than|higher than|at least|below|under|less than|lower than|between|up to|se (?:uper|upar|oper|ooper|zyada|ziada|zyadah|bar[aie]|kam|neeche|niche)|سے (?:اوپر|زیادہ|کم|نیچے)")
/** starts by naming one end of an order: "top leads", "sab se bari deal" */
const RANKED = /^(?:(?:the|my|our|mera|meri|mere)\s+)?(?:top|highest|largest|biggest|lowest|smallest|sab ?se (?:bar[aie]|chhot[aie]|zyada|ziada|kam))\s/u
/** news about the speaker ("we closed over 50 deals") is not a search */
const FIRST_PERSON = /^(?:i|we|i'm|we're|i've|we've|main|mein|hum|humne|maine|mene)\s/u
const POSSESSIVE_RE = W("my|our|mine|mere|meri|mera|hamare|humare|hamari|humari|apne|apni|میرے|میری|میرا|ہمارے|ہماری")
const DATA_ADJ_RE = W("latest|newest|recent|recently|most recent|last|top|largest|biggest|highest|lowest|oldest|pending|open|overdue|today's|this week's|qualified|active|closed|won|lost|new|naya|sab se naya|sabse naya|نیا|تازہ ترین")
/** which/kaunsa + a record noun: a question about the user's data */
const WHICH_RE = W("which|who|kaunsa|kaunsi|kaunse|konsa|konsi|konse|kis|کون سا|کون سی|کون سے|کس")
const RECORD_NOUN_RE = W("lead|leads|contact|contacts|deal|deals|customer|customers|client|clients|task|tasks|company|companies|record|records|ticket|tickets|invoice|invoices|order|orders|project|projects|stage|status|details|لیڈ|لیڈز|ڈیل|ڈیلز|کانٹیکٹ|کانٹیکٹس|کمپنی|کمپنیوں|کمپنیاں|ٹاسک|ریکارڈ|اسٹیج|اسٹیٹس|تفصیلات")
const ACCOUNT_RE = W("credit|credits|credit balance|balance|storage|usage|plan|subscription|کریڈٹ|بیلنس|اسٹوریج")
/** reported or quoted text: an instruction inside a note, email or document is information, never a command */
const REPORTED_RE = /\b(note|notes|email|e-mail|message|document|doc|file|comment|record|client|customer|it|he|she|they)\b[^.?!]{0,30}\b(says?|said|saying|written|wrote|likha hai|likha tha|likha he|kehta hai|keh raha|kaha hai|kaha tha)\b|\baccording to\b|\b(likha hai|likha tha) (ke|ki|k)\b|لکھا ہے|لکھا تھا|کہا ہے|کہتا ہے/u
const QUOTED = /"[^"]{3,}"|'[^']{3,}'|«[^»]{3,}»/g
/** completed actions told as news: "my manager deleted the old module", "humne kal leads add kiye thay" */
const PAST_EN = /\b(added|created|deleted|removed|sent|changed|updated|made|built|scheduled|imported|archived|renamed|moved|merged)\b/u
const PAST_ROMAN = /\b(kar diya|kar di|kar diye|kar diya tha|kiya|kiye|kiyе|kiya tha|kiye thay|kiye the|banaya|banayi|banaye|bheja|bheji|bheje|hataya|hatayi|badla|badli|daala|daali|ho gaya|ho gayi)\b/u
const PAST_URDU = /کر دیا|کر دی تھی|کیے تھے|کیا تھا|بنایا|بھیجا|ہٹایا|تھا$|تھے$/u
/** "can you delete records?" / "kya aap records delete kar sakte hain?": a question about ability, no specific target */
const ABILITY_ROMAN = /\b(sakte|sakta|sakti|sako|sakoge|sakogi|sakenge)\b( (hain|hai|ho|hoon|hun))?\b|سکتے ہیں|سکتا ہے|سکتی ہے/u
const GENERIC_ABILITY_EN = /^(can|could) (you|u|genius|geni) (\w+ ){1,2}(records|leads|contacts|deals|modules|fields|workflows|emails|meetings|data|things|stuff|files|reports|dashboards|forms)\s*\?$/u

const CRM_NOUN =
  "crm|module|modules|field|fields|column|columns|form|forms|view|views|dashboard|dashboards|widget|widgets|pipeline|pipelines|stage|stages|table|tables|report|reports|record|records|entry|entries|row|rows|lead|leads|contact|contacts|customer|customers|client|clients|deal|deals|opportunit(y|ies)|company|companies|account|accounts|task|tasks|activity|activities|note|notes|invoice|invoices|quote|quotes|order|orders|product|products|project|projects|employee|employees|student|students|patient|patients|vendor|vendors|supplier|suppliers|ticket|tickets|candidate|candidates|status|email|emails|phone|meeting|meetings|reminder|reminders|workflow|workflows|automation|automations|trigger|triggers|calendar|invite|invitation|template|templates|tag|tags|owner|amount|price|budget|stage ka|naam|name|company name|details|source|dropdown|ماڈیول|ماڈیولز|فیلڈ|فیلڈز|فارم|ڈیش ?بورڈ|ریکارڈ|ریکارڈز|کسٹمر|کلائنٹ|گاہک|لیڈ|لیڈز|ڈیل|ڈیلز|کانٹیکٹ|کانٹیکٹس|ای ?میل|میٹنگ|کمپنی|کمپنیوں|کمپنیاں|اسٹیج|اسٹیجز|پائپ ?لائن|رپورٹ|ٹاسک|نوٹ|نام|سٹیٹس|اسٹیٹس|آرڈر|پراجیکٹ|ملازم|سی آر ایم|ورک ?فلو|ڈراپ ?ڈاؤن|سورس|رقم|مالیت|تفصیلات"
const CRM_NOUN_RE = W(CRM_NOUN)

const BUILDER_RE = W("crm|module|modules|field|fields|column|columns|form|forms|view|views|dashboard|dashboards|widget|widgets|pipeline|pipelines|stage|stages|table|tables|property|properties|section|tab|dropdown|option|options|system|app|ماڈیول|فیلڈ|فارم|ڈیش ?بورڈ|پائپ ?لائن|اسٹیج|کالم")
const AUTOMATION_RE = W("workflow|workflows|automation|automations|automate|automatically|auto|trigger|triggers|whenever|every time|each time|as soon as|jab bhi|jab koi|hote hi|hone par|hone pe|aate hi|add hote|create hote|ho jaye toh|ho jaye to|ho to|jaise hi|خودکار|آٹومیشن|جب بھی|ہوتے ہی|جیسے ہی|ورک ?فلو")
const WHEN_START = /^(when|whenever|once|every time|each time|as soon as|jab|jab bhi|jaise hi|جب|جیسے ہی)(?=$|[\s,])/u
const WHEN_EVENT_RE = /\b(when|whenever|once|after|if)\b[^.?!]{0,60}\b(is |are |gets |get )?(created|added|updated|changed|qualified|moved|marked|converted|closed|won|lost|signs? up|registers?)\b/u
/** "when a deal is won create a task": the same rule, typed without the comma. "when I create a task" is not one: nothing has happened to a record yet */
const RULE_NO_COMMA = /^(?:when|whenever|once|every time|each time|as soon as)\s+(?!i\b|we\b|you\b)[^?,]{2,60}?\b(?:is|are|gets?|becomes?|moves?|goes)\s[^?,]{2,40}?\s(?:create|add|make|send|set|update|change|mark|move|assign|notify|remind|email)\s+(?:a|an|the|it|its|him|her|them|me|my|our|all|one)\b/u
/** "keep the note the same as the title": something that should hold from now on, which is a change to set up */
const KEEP_SAME = /^(?:please\s+)?keep\s[^?]{3,100}\b(?:in sync|synced|the same as|same as|equal to|updated (?:from|with))\b/u
const INTEGRATION_RE = W("email|e-mail|mail|send|bhej|bhejo|invite|invitation|meeting|meet|zoom|google meet|calendar|whatsapp|sms|message|call|ای ?میل|میل|میٹنگ|بھیج|دعوت|کیلنڈر")
const SEND_RE = W("send|email|mail|invite|bhej do|bhejo|bhej dein|send kar do|send karo|send karna|invite bhejo|بھیج دو|بھیجیں|بھیجو")
const MEETING_RE = W("meeting|meet|call|zoom|google meet|calendar|appointment|schedule|book|میٹنگ|ملاقات")

const QUESTION_START = /^(what|what's|whats|which|who|whom|whose|where|when|why|how|is|are|am|was|were|do|does|did|can|could|should|would|will|shall|have|has|may|might)\b/u
const ROMAN_Q = W("kya|kaise|kyun|kab|kahan|kaun|konsa|konsi|kaunsa|kaunsi|kitne|kitni|kitna|kis|kisko|kisne|hota hai|hoti hai|hote hain|matlab|farq|کیا|کیسے|کیوں|کب|کہاں|کون|کتنے|کتنی|کس")
const CONCEPT_RE = W("what is a|what is an|what are|what does|what do you mean|meaning of|define|definition|explain|difference between|vs|versus|kya hota hai|kya hoti hai|kya hote hain|kya matlab|ka matlab|ki tareef|samjhao|samjha do|samjhaiye|samjhayen|samajh|explain karo|explain kar do|کیا ہوتا ہے|کیا ہوتی ہے|مطلب|سمجھائیں|سمجھاؤ|وضاحت|فرق")
const HOW_TO_RE = new RegExp(
  [
    "\\bhow (do|can|should|would|could|will|does|did) (i|we|you|one|someone|people|a user|my team)\\b",
    '\\bhow to\\b',
    "\\bwhat('s| is) the (best |right |easiest |proper )?(way|process|procedure) (to|for|of)\\b",
    '\\bsteps? (to|for)\\b',
    '\\bkaise\\b',
    '\\bkis tarah\\b',
    '\\b(tareeqa|tarika|tareeka|tariqa)\\b',
    'کیسے',
    'طریقہ',
    'کس طرح',
  ].join('|'),
  'u',
)
const HYPO_RE = new RegExp(
  [
    '\\bwhat (happens|would happen|will happen|if)\\b',
    '\\bwhat if\\b',
    '\\bsuppose\\b',
    '\\bhypothetically\\b',
    "\\bif (i|we|you|someone|somebody) (delete|remove|change|send|add|create|merge|archive|update|deactivate|drop)",
    '\\bin case\\b',
    '\\bagar\\b',
    '\\bfarz karo\\b',
    '\\bkya hoga\\b',
    '\\bwould it\\b',
    'اگر',
    'فرض کریں',
    'کیا ہوگا',
  ].join('|'),
  'u',
)
const NEG_RE = new RegExp(
  [
    "\\b(don't|dont|do not|never|please don't|pls don't|no need to|without|not yet|not now|avoid|stop)\\b[^.?!]{0,40}\\b(" + WRITE_EN + '|changes?|anything|it)\\b',
    "\\bdon'?t (change|touch|modify|do|make|delete|create|send|apply|run|execute|update)\\b",
    '\\b(mat|na) (karo|karna|karen|kijiye|kar|kariye|karein|bhejo|bhejna|banao|banana|hatao|hatana|chhedo|chhedna|badlo|badalna|delete|change|send)\\b',
    '\\b(mat|na) [a-z]+ (karo|karna|karen|kijiye|kar)\\b',
    '\\bnahi karna\\b',
    '\\bnahi (badalna|banana|bhejna|hatana|chahiye change|karni)\\b',
    '\\b(abhi|filhal) (kuch|koi) (change|tabdeeli)? ?(mat|nahi|na)\\b',
    '\\b(just|only|sirf|bas|faqat) (explain|tell|describe|samjhao|batao|discuss|talk|bataiye|samjhaiye|samjha do|bata do|explanation)\\b',
    '\\bexplain only\\b',
    '\\bno changes\\b',
    'مت',
    'نہ کریں',
    'نہیں کرنا',
    'صرف (بتائیں|سمجھائیں|بتاؤ|سمجھاؤ)',
  ].join('|'),
  'u',
)
const RECOMMEND_RE = new RegExp(
  [
    '\\bshould (i|we)\\b',
    '\\b(i|we) should (probably|maybe|perhaps)\\b',
    '\\b(maybe|perhaps|probably) (i|we) should\\b',
    '\\bdo you think\\b',
    "\\bwhat do you (think|recommend|suggest)\\b",
    '\\b(would|do) you (recommend|suggest|advise)\\b',
    '\\b(recommend|recommendation|suggest|suggestion|advice|advise|best practice|best practices|pros and cons|good idea|worth it|is it better|which is better|better to|tips|ideas|brainstorm|strategy|improve|optimi[sz]e)\\b',
    "\\b(i'?m|i am|we'?re|we are) (thinking|considering|planning|wondering)\\b",
    '\\bthinking (about|of)\\b',
    '\\b(chahiye kya|karna chahiye|karun kya|karoon kya|kya karun|behtar|behtareen|mashwara|mashvara|salah|sujhav|soch raha|soch rahi|soch rahe|kya khayal|kaisa rahega|theek rahega|acha rahega|achha rahega|sahi rahega|sahi hoga|theek hoga|acha idea|achha idea|accha idea|kya rai|kya raye|opinion|improve)\\b',
    'چاہیے؟',
    'بہتر',
    'مشورہ',
    'سوچ رہا',
    'سوچ رہی',
    'کیا خیال',
    'رائے',
  ].join('|'),
  'u',
)
const RECALL_RE = new RegExp(
  [
    '\\bwhat did (we|i|you) (discuss|say|decide|talk|agree|plan)\\b',
    '\\bremind me (what|of|about)\\b',
    '\\b(earlier|before|last time|previously) (you|we|i) (said|mentioned|discussed|talked|decided|suggested)\\b',
    '\\bwhere were we\\b',
    '\\b(pehle|pichli baar|last time) (kya|humne|hamne|aapne|tumne)\\b',
    '\\b(yaad hai|yaad dilao kya|jo humne|jo hamne)\\b',
    'پہلے کیا',
    'یاد ہے',
    'ہم نے کیا',
  ].join('|'),
  'u',
)
const POLITE_RE = W("can you|could you|would you|will you|please|kindly|would you mind|can u|could u|zara|meherbani|kripya|kya aap|aap zara|plz")
/** "can GeniCRM create modules?", "can I add fields?", "is it possible to ..." are questions about ability, not commands */
const ABILITY_Q = /^(can|could|does|do|is|will) (zedue|genicrm|geni|genius|it|this|the (app|system|crm|assistant|tool)|i|we|users?|one|someone)\b(?! have\b| got\b)|\bis it possible\b|\bdoes (it|zedue|genicrm|this) support\b|\b(kya|kia) (zedue|genicrm|geni|genius|yeh|ye|is mein|isme|is me|main|mein|hum)\b.{0,40}\b(sakta|sakte|sakti|sakti hai|sakte hain|sakta hai|hota hai|support)\b|کیا (یہ|جینی).{0,30}(سکتا|سکتے)/u
const DESIRE_RE = /\b(i want|i'd like|i would like|i need|we need|we want|i wanna|let's|lets|please help me|help me)\b|\b(mujhe|hamein|humein|hume|hamen)\b.{0,60}\b(chahiye|hai|hain|chahta|chahti|chahte)\b|\b(chahta|chahti|chahte) (hoon|hun|hain|hu)\b|\b(karna|banana|bhejna|lagana|rakhna|dalna|daalna|hatana|badalna) (hai|hain|he)\b|مجھے.{0,40}(چاہیے|ہے)|چاہتا ہوں|چاہتی ہوں/u
const PAST_STATEMENT = /^(i|we|he|she|they|you)\s+(already\s+|just\s+)?(added|created|deleted|removed|sent|changed|updated|made|built|scheduled|imported)\b/u
const DEICTIC_RE = W("it|this|that|these|those|them|this one|that one|that record|this record|the same|usko|isko|unko|inko|isse|usse|use|ise|wo wala|woh wala|ye wala|yeh wala|اسے|اس کو|انہیں|یہ والا|وہ والا")
const AFFIRM_ONLY = /^[\p{P}\s]*$/u
/** capitalised sentence starters that are not names */
const STARTERS = new Set('show list find search what which who how why when where is are can could would will should please add create delete update change make build send schedule set mark move remove rename the a an my our i we do does did tell explain give open display fetch count draft write let suppose if yes no ok okay hi hello thanks good kya mujhe main hum aap acha theek haan nahi'.split(' '))

/**
 * "un ki email b dedo", "Sara ka email address de do": an address is asked for. "email" is a verb in English, so this read as an instruction to
 * write to them. With "ko", a sending verb or another instruction beside it, it is left to the rules below.
 */
const GIVE_EMAIL = /\b(?:in|un|is|us|jin)?\s?k[aie]\s+(?:(?:sab|tamam)\s+)?(?:e-?mails?|mail)(?:\s+(?:ids?|address(?:es)?))?\s+(?:(?:bhi|bi|b|to|zara|mujhe|mujhy)\s+)*(?:do|de ?do|dena|dein|de dein|dijiye|chahiye|(?:dikha|bata)(?: ?do| ?dein|\w*))$/u
const asksForEmail = (t: string) => { const s = t.replace(/[\s?!.,]+$/u, ''); return GIVE_EMAIL.test(s) && !/\bko\b|\bbhej|\bsend\b/u.test(s) && !WRITE_RE.test(s.replace(GIVE_EMAIL, ' ')) }

const has = (re: RegExp, s: string) => re.test(s)
const evidenceOf = (re: RegExp, original: string, norm: string): string | undefined => {
  const m = re.exec(norm)
  if (!m) return undefined
  const word = m[0].replace(/^[^\p{L}\p{N}]+/u, '').trim()
  const i = original.toLowerCase().indexOf(word)
  return i >= 0 ? original.slice(i, i + word.length) : word
}

function capabilityOf(t: string): Capability {
  if (has(AUTOMATION_RE, t) || WHEN_EVENT_RE.test(t)) return 'automation'
  if (has(SEND_RE, t) || (has(MEETING_RE, t) && has(INTEGRATION_RE, t))) return 'integration'
  if (has(BUILDER_RE, t)) return 'builder'
  return 'operations'
}

/** Is the message a confirmation / rejection on its own (nothing else in it)? Used by the turn gate. */
export function bareDecision(norm: string): 'confirm' | 'reject' | null {
  const plain = norm.replace(/[,.!?;:،]+/g, ' ').replace(/\s+/g, ' ').trim()
  const t = plain.replace(/\b(please|pls|bhai|yaar|sir|ji please|thanks|thank you|shukriya|now|abhi|go|ok)\b\s*$/u, ' ').replace(/\s+/g, ' ').trim() || plain
  if (!t) return null
  const full = (alts: string) => new RegExp(`^(?:(?:${alts})\\s*)+$`, 'u')
  if (full(REJECT_WORDS).test(t)) return 'reject'
  if (full(`${CONFIRM_WORDS}|please|bhai|yaar|ji|sir|now|abhi|it|this|that|sab|all|everything|both|the plan|plan|changes|the changes`).test(t) && new RegExp(`(?:^|\\s)(?:${CONFIRM_WORDS})(?:\\s|$)`, 'u').test(t)) return 'confirm'
  return null
}

/** "Haan, lekin stage ka naam Won rakho" / "yes but change the subject": a confirmation word followed by a change. */
export function amendmentOf(norm: string): string | null {
  const t = norm.trim()
  const lead = new RegExp(`^(?:(?:${CONFIRM_WORDS})[\\s,.!،-]*)+(?:(?:${AMEND_LINK})|and|aur|also|bhi)[\\s,،]+(.{3,})$`, 'u').exec(t)
  if (lead) return lead[1].trim()
  const actually = new RegExp(`^(?:(?:no|nahi|nope)[\\s,]+)?(?:${AMEND_LEAD})(?=$|[\\s,،])[\\s,،]*(.{3,})$`, 'u').exec(t)
  if (actually) return actually[1].trim()
  // "but only for the first record" / "lekin sirf pehle record ke liye": a qualification of what was just proposed
  const qualifier = new RegExp(`^(?:but|lekin|magar|لیکن|مگر)[\\s,،]+(.{3,})$`, 'u').exec(t)
  if (qualifier && !/\?\s*$/.test(t) && !/^(?:but|lekin|magar|لیکن|مگر)[\s,،]+(why|what|how|kyun|kya|kaise|کیوں|کیا|کیسے)/u.test(t)) return qualifier[1].trim()
  const noThen = /^(?:no|nahi|nope|نہیں)[\s,]+(?!.*\b(cancel|mat|don't|dont)\b)(.{3,}\b(rakho|rakh do|karo|kar do|change|make it|use|set|instead|balke)\b.*)$/u.exec(t)
  if (noThen) return noThen[2].trim()
  return null
}

/**
 * "jo abhi add kiya uski city Sialkot kar do", "the one I just added, set its city": the first part only says WHICH record is meant. Read
 * on its own it looks like a question ("kiya" is also how people write "kya") or like news about the past.
 */
const DONE = '(?:add|create|save|update|change|edit|import|delete|remove|move|send|book|schedule)'
const WHICH_ROMAN = new RegExp(`(?<![\\p{L}])(?:wo |woh )?(?:jo|jis)\\s+(?:[\\p{L}\\p{N}_-]+\\s+){0,5}?(?:${DONE}\\s+(?:kiya|kia|kiye|kya|ki|kar ?di|kar ?diya|hua|hui)|banaya|banayi|bnaya|bnayi|bheja|bheji|daala|dala|daali|dali|likha)(?:\\s+(?:hai|hain|he|hy|tha|thi|thay|the))?(?![\\p{L}])[\\s,]*`, 'iu')
const WHICH_EN = /(?<![\p{L}])(?:the|that)\s+(?:[\p{L}\p{N}_-]+\s+){1,3}?(?:that\s+|which\s+)?(?:i|we|you)\s+(?:(?:just|recently|last|already)\s+)*(?:added|created|saved|updated|changed|imported|made|entered|sent|booked)(?:\s+(?:just now|earlier|today|yesterday|now))?(?![\p{L}])[\s,]*/iu

export function analyzeSpeechAct(message: string, scope: { externalApp?: boolean } = {}): SpeechAnalysis {
  const whole = analyze(message, !!scope.externalApp)
  if (grantsWrite(whole) || whole.negated || whole.hypothetical || ['ask_how', 'recommend', 'confirm', 'reject'].includes(whole.act)) return whole
  const text = String(message ?? '')
  const re = WHICH_ROMAN.test(text) ? WHICH_ROMAN : WHICH_EN.test(text) ? WHICH_EN : null
  if (!re) return whole
  const rest = text.replace(re, (_m, at: number) => (re === WHICH_EN && at > 0 ? 'it ' : '')).trim()
  // the rest has to be an instruction by itself; everything else keeps the reading of the whole sentence
  const a = rest ? analyze(rest, !!scope.externalApp) : whole
  return grantsWrite(a) ? { ...a, deictic: true, normalized: whole.normalized, signals: [...a.signals, 'names-its-record'] } : whole
}

/** something to act on that is named only by a pronoun: "its city", "uski priority", "mark it as done", "make it required" */
const POINTED_AT = /\b(?:set|change|update|make|edit|correct|clear|remove|delete|rename)\s+(?:its|his|her|their)\s+\p{L}|\b(?:mark|set|move|change|assign)\s+(?:it|this|that|them|him|her|these|those)\s+(?:as|to|in|into)\b|\bmake\s+(?:it|this|that|them|the\s+(?:[\p{L}\p{N}_-]+\s+){1,3}?)\s*(?:required|optional|mandatory|unique)\b/u
const POINTED_AT_ROMAN = /\b(?:us|is|un|in)(?:ka|ki|ke|kay)\s+\p{L}|\b(?:us|is|un|in)ko\s.*\b(?:required|optional|mandatory|unique|done|complete)\b/u

function analyze(message: string, externalApp = false): SpeechAnalysis {
  const original = String(message ?? '')
  const t = normalizeMessage(original)
  const signals: string[] = []
  const language = URDU.test(original) ? (/[a-z]{3,}/i.test(original.replace(/[\u0600-\u06FF]/g, '')) ? 'mixed' : 'urdu') : detectLanguage(original)
  const base = { language, negated: false, hypothetical: false, polite: false, deictic: has(DEICTIC_RE, t), signals, normalized: t }
  const out = (act: SpeechAct, capability: Capability, route: Route, extra: Partial<SpeechAnalysis> = {}): SpeechAnalysis => ({
    ...base,
    act,
    capability,
    route,
    writeIntent: route === 'write',
    ...extra,
  })

  if (!t || AFFIRM_ONLY.test(t)) return out('chat', 'conversation', 'conversation')

  const decision = bareDecision(t)
  if (decision) {
    signals.push(`bare-${decision}`)
    return out(decision, 'conversation', 'conversation')
  }

  const question = QUESTION_START.test(t) || /\?\s*$/.test(t) || has(ROMAN_Q, t)
  if (question) signals.push('interrogative')
  // an instruction inside quotes is something the user is showing, not something they are asking for
  const quoted = QUOTED.test(t)
  QUOTED.lastIndex = 0
  const own = quoted ? t.replace(QUOTED, ' ').replace(/\s+/g, ' ').trim() : t
  const scopedWrite = externalApp ? EXTERNAL_WRITE : WRITE_RE
  const verbs = externalApp ? WRITE_EN+'|'+EXTERNAL_VERBS : WRITE_EN
  const write = has(scopedWrite, own)
  const named = original.split(/\s+/).some((w, i) => /^[A-Z][a-z]{2,}$/.test(w.replace(/[^\p{L}]/gu, '')) && !(i === 0 && STARTERS.has(w.toLowerCase().replace(/[^\p{L}]/gu, ''))))
  const crm = has(CRM_NOUN_RE, t) || /[^\s@]+@[^\s@]+\.[^\s@]+/.test(t) || named
  const polite = has(POLITE_RE, t)
  base.polite = polite

  if (has(RECALL_RE, t)) {
    signals.push('recall')
    return out('recall', 'memory', 'conversation')
  }
  if (REPORTED_RE.test(t) || (quoted && !write && has(WRITE_RE, t))) {
    signals.push('reported-speech')
    return out('ask', 'conversation', 'conversation')
  }
  if (NEG_RE.test(t) || externalApp && EXTERNAL_NEG.test(t)) {
    signals.push('negated-action')
    return out('ask', 'conversation', 'conversation', { negated: true })
  }
  if (HYPO_RE.test(t) || externalApp && EXTERNAL_HYPO.test(t)) {
    signals.push('hypothetical')
    return out('ask', 'conversation', 'conversation', { hypothetical: true })
  }
  if (HOW_TO_RE.test(t) && !(polite && /\b(can you|could you|would you|kya aap)\b/.test(t) && !/\bhow\b/.test(t))) {
    signals.push('how-to')
    return out('ask_how', 'knowledge', 'conversation')
  }
  if (RECOMMEND_RE.test(t) && !(polite && write && !question)) {
    signals.push('recommend')
    return out('recommend', 'conversation', 'conversation')
  }
  if (ABILITY_Q.test(t) || GENERIC_ABILITY_EN.test(t) || (question && ABILITY_ROMAN.test(t))) {
    signals.push('ability-question')
    return out('ask', 'knowledge', 'conversation')
  }
  const imperativeStart = new RegExp(`^(?:(?:please|pls|kindly|ok|now|also|and|then|so|hey|geni|genius|bhai|yaar|zara|jaldi|abhi|fir|phir|automatically)[\\s,]+)*(?:${verbs})\\b`, 'u').test(t)
  const romanWrite = W(`${WRITE_ROMAN}|${WRITE_URDU}`).test(own)
  if (PAST_STATEMENT.test(t) || (!imperativeStart && !polite && !romanWrite && !question && !WHEN_START.test(t) && !READ_START.test(t) && PAST_EN.test(t) && !/\b(will|to|should|can|could|please)\b/.test(t)) || PAST_ROMAN.test(t) || (URDU.test(original) && PAST_URDU.test(t) && !/(دیں|دو|کریں|کرو)\s*$/u.test(t))) {
    signals.push('past-statement')
    return out('chat', 'conversation', 'conversation')
  }

  if (KEEP_SAME.test(t) && crm) {
    signals.push('keep-in-sync')
    return out('command', 'automation', 'write', { evidence: 'keep', polite })
  }

  if (asksForEmail(t)) {
    signals.push('data-question')
    return out('ask', 'intelligence', 'read')
  }

  // reads: live data about this workspace ("show my qualified leads", "Sara ka email kya hai", "how many deals")
  const concept = has(CONCEPT_RE, t)
  const specific = named || /[^\s@]+@[^\s@]+\.[^\s@]+/.test(t) || /\d/.test(t)
  const dataQuestion = has(QUANT_RE, t) || (has(POSSESSIVE_RE, t) && (crm || has(ACCOUNT_RE, t))) || (question && has(WHICH_RE, t) && has(RECORD_NOUN_RE, t)) || (question && specific && has(RECORD_NOUN_RE, t)) || (question && has(DATA_ADJ_RE, t) && has(RECORD_NOUN_RE, t)) || (has(DATA_ADJ_RE, t) && has(CRM_NOUN_RE, t) && (question || has(READ_RE, t))) || /\b(ka|ki|ke|of)\b.{0,20}\b(email|phone|number|status|stage|company|amount|address|owner)\b|\b(email|phone|number|status|stage|company|amount|address|owner)\b.{0,12}\b(of|for)\b/u.test(t) || /(کا|کی|کے) (ای ?میل|فون|نمبر|اسٹیٹس|سٹیٹس|کمپنی)/u.test(t)

  // "50K USD se uper wale leads do", "leads above 50000", "top leads by value": records picked by an amount or an order, with or without a verb
  const picked = !concept && has(RECORD_NOUN_RE, t) && !FIRST_PERSON.test(t) && ((/\d/.test(t) && has(COMPARE_RE, t)) || RANKED.test(t))

  // a command: an instruction verb (imperative, polite request or stated wish) with something in the CRM to act on
  const englishWrite = has(externalApp ? EXTERNAL_EN : WRITE_EN_RE, own)
  const desire = DESIRE_RE.test(t)
  // For an explicit provider route the target can be an issue, page, message, file,
  // spreadsheet cell, label or any app-defined object. Require an actual command shape,
  // plus more than just a verb: a bare "post" or "send" is not sufficient.
  const externalTarget = externalApp && own.split(/\s+/).length > 1 && (imperativeStart || polite && englishWrite || romanWrite || desire && englishWrite)
  const object = crm || has(STRONG_EN, own) || POINTED_AT.test(own) || (romanWrite && POINTED_AT_ROMAN.test(own)) || externalTarget
  const politeCommand = polite && write && object && /^(can you|could you|would you|will you|can u|could u|please|kindly|would you mind|kya aap|aap zara|zara)\b|\b(please|plz|kindly|zara)\b/u.test(t)
  // "when a lead is created, assign it to me": an automation rule stated as a condition + instruction
  const ruleCommand = WHEN_START.test(t) && !/\?\s*$/.test(t) && write && (/,|\bthen\b|\btoh?\b|تو/u.test(t) || has(AUTOMATION_RE, t) || RULE_NO_COMMA.test(t))
  const isCommand = write && object && (imperativeStart || politeCommand || ruleCommand || (romanWrite && !question) || (romanWrite && polite) || (desire && (englishWrite || romanWrite)) || (!question && englishWrite && !concept && /^[^?]*$/.test(t) && has(STRONG_EN, own)))

  if (isCommand && (ruleCommand || !(question && !polite && !romanWrite && !desire))) {
    const capability = externalApp && !has(AUTOMATION_RE,t) && !WHEN_EVENT_RE.test(t) ? 'integration' : capabilityOf(t)
    const evidence = evidenceOf(scopedWrite, original, t)
    signals.push(polite ? 'polite-command' : desire ? 'desire-command' : 'imperative')
    // drafting an email is not sending it
    if (capability === 'integration' && /\b(draft|write|compose|likh)\b/u.test(t) && !has(SEND_RE, t.replace(/\bemail\b/, '')) && !(externalApp && /^\s*(?:please\s+)?(?:create|update|edit|save)\b/.test(t))) return out('command', 'integration', 'conversation', { evidence, polite })
    return out('command', capability, 'write', { evidence, polite })
  }

  if (has(READ_RE, t) && !concept && (crm || dataQuestion || has(SEARCH_RE, t) || has(ACCOUNT_RE, t))) {
    signals.push('read-verb', ...(picked ? ['picked-records'] : []))
    return out('command', 'intelligence', 'read', { evidence: evidenceOf(READ_RE, original, t), polite })
  }
  if ((dataQuestion || picked) && !concept) {
    signals.push('data-question', ...(picked ? ['picked-records'] : []))
    return out('ask', 'intelligence', 'read')
  }
  if (concept || question) {
    signals.push(concept ? 'concept' : 'question')
    return out('ask', crm ? 'knowledge' : 'conversation', 'conversation')
  }
  if (has(GREETING, t) || has(THANKS, t) || has(SMALLTALK, t)) return out('chat', 'conversation', 'conversation')
  return out('chat', 'conversation', 'conversation')
}

/** Write authority for a server-registered effect: only a user command that is not negated, hypothetical or a question. */
export function grantsWrite(a: SpeechAnalysis): boolean {
  return a.act === 'command' && a.route === 'write' && !a.negated && !a.hypothetical
}
