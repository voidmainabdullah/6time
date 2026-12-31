# Zedue provider routing and capability coverage update

Base: Zedue-Final-Audit.zip (2026-12-30). No production or repository modifications.

## Before / After
- Explicit MCP requests could fall through to native email/meeting tools. Now an explicit MCP or selected `@app` binds the requested active toolkit; disconnected or ambiguous choices stop without a write.
- Generic email/meeting requests previously could use a configured global email service without a connected account. Now the native integration is selected only when actually connected, otherwise a sole compatible MCP account is selected; several valid MCP choices require selection. Calendar event operations go through their connected calendar toolkit. Native Zoom no longer implicitly uses a separate Google or global mail provider. Existing transactional/system email outside Genius is unchanged.
- Native signed previews bind provider/account identity and execution checks that it has not changed; MCP approval identifies provider and connection, and the live tool contract is revalidated. No silent switching accounts. The CRM `link record to company` intent is no longer confused with app connection.
- The Test tools UI now discovers exact account-scoped provider IDs across paginated tool inventory, searches all returned tools, and renders in batches. Genius selects relevant tools and can search the full permitted pool by exact ID. Discovery status differentiates read, approval, role/schema restrictions and policy-blocked tools. See `connected-tool-coverage.md` for classification boundaries and Gmail inventory.
- Source catalogue is 163 unique apps, not 189. No missing 26 app names were supplied or verified. All configured connected catalogue apps use the generic inventory/schema path; that does not imply every tool is safe, permitted or live-tested.
- Official Gmail catalogue has 61 nondeprecated IDs: 25 known reads, 18 supported approved writes, 18 restricted. Existing supported operations include drafts, labels, reading messages/threads, single-recipient mail/reply/forward, and reversible trash/restore. Direct send-draft remains blocked because the provider's mutable draft ID lacks a version precondition; inspect draft first and use separately approved exact recipient/subject/body if desired. Credential/security changes, raw MIME and bulk/permanent destructive operations retain restrictions.

## Verification
- Final combined regression: 240/240 tests passed, 10 test files; mocked chat entry, explicit MCP while native connected, provider routing, connected inventory, Gmail coverage, directory, cross-app and record-binding.
- Project-wide TypeScript: passed.
- Vite client and SSR builds: passed; existing nonfatal dynamic-import warnings remain.
- Source changes: 22 code/test files, 540 additions, 107 deletions. Database migrations: 0 new, 41 total. No live accounts, production deployment, provider actions, or Git push performed.

The next acceptance gate is an isolated live account: test explicit `@Gmail`, `@Google Calendar` and `@Google Meet`, disconnected providers, multiple accounts, exact sender and a safe synthetic action with explicit approval. Counts may differ with actual provider settings and grants. Do not infer API action success from catalogue discovery alone.
