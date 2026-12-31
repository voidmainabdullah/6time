import { ROSTER } from './core/roster'
import { GENIUS_TOOLS, type GeniusTool } from './tools/registry'

/**
 * Capability registry: one entry per thing Studio can do (or knows it cannot do yet). The planner may only choose from this list,
 * and a request that needs something marked "unsupported" is answered honestly instead of invented.
 * Every patch operation must appear in `ops`; a test fails when a new operation is added without being registered here.
 */
export type CapabilityStatus = 'supported' | 'read_only' | 'unsupported'

export interface Capability {
  id: string
  domain: 'workspace' | 'schema' | 'data_flow' | 'ui' | 'automation' | 'analytics' | 'security' | 'search' | 'records'
  title: string
  description: string
  status: CapabilityStatus
  /** the typed operations (patch ops, or the named engine) that implement it */
  ops: string[]
  /** needs the user to press Apply (writes configuration) */
  writesConfig: boolean
  /** the permission the signed-in user needs */
  permission: string
  /** can be applied twice without a second effect */
  idempotent: boolean
  /** what the user must still do or know */
  note?: string
}

/** what the plan agents may really propose, by family: a new operation of a family is registered by adding it to its agent (src/genius/core/roster.ts) */
const planOps = (...families: string[]): string[] => ROSTER.flatMap((a) => a.ops).filter((o) => families.some((x) => o.startsWith(x)))
const toolNames = (keep: (t: GeniusTool) => boolean): string[] => (GENIUS_TOOLS as readonly GeniusTool[]).filter(keep).map((t) => t.name)

export const CAPABILITIES: Capability[] = [
  { id: 'workspace.create', domain: 'workspace', title: 'Build a CRM in the workspace that is open', description: 'A CRM planned in the chat is added to the workspace that is open, next to what is already there, once the plan is approved. Only a design drafted in the preview can be published to a new workspace instead; the person picks that.', status: 'supported', ops: ['blueprint'], writesConfig: true, permission: 'manageFields', idempotent: true },
  { id: 'schema.module', domain: 'schema', title: 'Modules', description: 'Create, rename and archive modules (All Modules / Module Builder).', status: 'supported', ops: ['add_module', 'update_module', 'remove_module', ...planOps('module.')], writesConfig: true, permission: 'manageFields', idempotent: true, note: 'Modules that hold records are archived, never deleted.' },
  { id: 'schema.field', domain: 'schema', title: 'Fields', description: 'Add, change and remove fields, required/unique rules, options (Field Manager).', status: 'supported', ops: ['add_field', 'update_field', 'remove_field', ...planOps('field.')], writesConfig: true, permission: 'manageFields', idempotent: true },
  { id: 'data_flow.relationship', domain: 'data_flow', title: 'Relationships (data flow)', description: 'Parent/child links stored on the child, with cardinality and delete rules.', status: 'supported', ops: ['add_relationship', 'update_relationship'], writesConfig: true, permission: 'manageFields', idempotent: true },
  { id: 'data_flow.event_rules', domain: 'data_flow', title: 'Data Flow page rules (keep a field in sync with another)', description: 'Rules on the Data Flow page that copy or update a field on linked records when another field changes: create, edit, switch on, roll back, remove.', status: 'supported', ops: planOps('dataflow.'), writesConfig: true, permission: 'manageWorkflows', idempotent: true, note: 'Created switched off; switching one on is a separate, approved step.' },
  { id: 'ui.edit', domain: 'ui', title: 'Edit, copy or remove existing forms, views, dashboards and workflows', description: 'Changes an object that is already there, by its real id.', status: 'supported', ops: planOps('object.'), writesConfig: true, permission: 'manageFields', idempotent: true, note: 'Removing needs Full access.' },
  { id: 'schema.pipeline', domain: 'schema', title: 'Pipelines / stages', description: 'Status stages on a module and the allowed moves.', status: 'supported', ops: ['add_pipeline', 'update_pipeline', ...planOps('pipeline.')], writesConfig: true, permission: 'manageFields', idempotent: true },
  { id: 'schema.formula', domain: 'schema', title: 'Calculations', description: 'Exact decimal formulas, with test cases.', status: 'supported', ops: ['add_formula', 'update_formula', ...planOps('formula.')], writesConfig: true, permission: 'manageFields', idempotent: true },
  { id: 'ui.form', domain: 'ui', title: 'Forms', description: 'Record forms and their sections (Form Builder).', status: 'supported', ops: ['add_form', 'update_form', ...planOps('form.')], writesConfig: true, permission: 'manageForms', idempotent: true },
  { id: 'ui.view', domain: 'ui', title: 'Views', description: 'Table, kanban, calendar and other views with filters and sorting (View Builder).', status: 'supported', ops: ['add_view', 'update_view', ...planOps('view.')], writesConfig: true, permission: 'manageFields', idempotent: true },
  { id: 'automation.workflow', domain: 'automation', title: 'Workflows', description: 'Trigger, conditions and in-app actions (update, create record, task, notify). New workflows start switched off until approved after a dry run.', status: 'supported', ops: ['add_workflow', 'update_workflow', 'enable_workflow', 'disable_workflow', ...planOps('workflow.')], writesConfig: true, permission: 'manageWorkflows', idempotent: true, note: 'Runs only while the app is open; no email, SMS or outside calls.' },
  { id: 'automation.graph', domain: 'automation', title: 'Branching workflow graph', description: 'True/false branches, parallel paths, waits, retries and background execution.', status: 'unsupported', ops: [], writesConfig: false, permission: 'manageWorkflows', idempotent: false, note: 'Workflows are one trigger, conditions and a list of actions. Use two workflows for two outcomes.' },
  { id: 'analytics.dashboard', domain: 'analytics', title: 'Dashboards and Overview analytics', description: 'Dashboard widgets; every module also gets automatic analytics on the Overview.', status: 'supported', ops: ['add_dashboard', 'update_dashboard', ...planOps('dashboard.')], writesConfig: true, permission: 'manageDashboards', idempotent: true },
  { id: 'security.role', domain: 'security', title: 'Roles and permissions', description: 'Roles with least-privilege grants, per-module and per-field access.', status: 'supported', ops: ['add_role', 'update_permissions'], writesConfig: true, permission: 'manageFields', idempotent: true, note: 'Never grants access to settings.' },
  { id: 'search.query', domain: 'search', title: 'Search (typed QuerySpec)', description: 'Search page and “Ask in plain words”: text, exact filters, linked-record conditions, sorting and totals, all run locally with permissions.', status: 'supported', ops: ['queryspec'], writesConfig: false, permission: 'viewModules', idempotent: true },
  { id: 'search.config', domain: 'search', title: 'AI-built search pages (saved SearchConfig)', description: 'A named, shareable search page with chosen facets and layout, created by prompt.', status: 'unsupported', ops: [], writesConfig: false, permission: 'manageFields', idempotent: false, note: 'Searches can be saved per workspace on the Search page; they are not yet pages in the navigation.' },
  { id: 'search.semantic', domain: 'search', title: 'Meaning-based (vector) search', description: 'Embeddings over long text.', status: 'unsupported', ops: [], writesConfig: false, permission: 'viewModules', idempotent: true, note: 'Search uses exact filters and ranked word matching.' },
  { id: 'records.read', domain: 'records', title: 'Read records', description: 'Counts, totals, status splits and the newest records, only what the user may see.', status: 'read_only', ops: ['record_digest'], writesConfig: false, permission: 'viewModules', idempotent: true },
  { id: 'records.write', domain: 'records', title: 'Add, update, link, move and delete records by prompt', description: 'Changes to records asked for in the chat: shown as a card with the exact values before and after, written only when you press Approve, then read back and checked. A deleted record goes to the trash.', status: 'supported', ops: [...planOps('records.'), ...toolNames((t) => t.kind === 'write' && !t.external)], writesConfig: false, permission: 'createRecords', idempotent: false },
  { id: 'records.outreach', domain: 'records', title: 'Send one email or book one meeting', description: 'An email to one person, or a video meeting with one guest, asked for in the chat and approved one at a time.', status: 'supported', ops: toolNames((t) => t.kind === 'write' && !!t.external), writesConfig: false, permission: 'editRecords', idempotent: false, note: 'Needs a connected email or calendar service. Workflows cannot send them.' },
]

/** Every patch operation the schema defines must be registered above. */
export const REGISTERED_OPS = new Set(CAPABILITIES.flatMap((c) => c.ops))

export const unsupportedCapabilities = () => CAPABILITIES.filter((c) => c.status === 'unsupported')

/** One short paragraph for prompts: what exists, and what must be refused or left out and disclosed. */
export function capabilityDigest(): string {
  const yes = CAPABILITIES.filter((c) => c.status !== 'unsupported').map((c) => c.title).join('; ')
  const no = unsupportedCapabilities().map((c) => c.title).join('; ')
  return `WHAT GENIUS CAN DO: ${yes}. NOT AVAILABLE YET (say so plainly, leave it out, and suggest the closest supported option): ${no}.`
}
