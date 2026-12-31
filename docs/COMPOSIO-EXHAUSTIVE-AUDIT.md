# Zedue — Exhaustive connected-tool verification (2026-12-30)

## Scope and result
All 166 source catalogue apps were reconciled to their public official Composio toolkit docs. Every one of 23,567 documented IDs was checked through the synthetic paginated connected-account inventory and exact-ID discovery/policy path. There were zero inventory/ID coverage discrepancies in this audit. This verifies Zedue's local capability discovery and mock dispatch paths, not authenticated provider availability or live execution. No actual provider mutation, login, payment, message, deployment, or Git write occurred.

The original roadmap was 189 entries, with 159 confirmed toolkit IDs and 30 unconfirmed. Three exact matches were discovered and added: Adobe Acrobat Sign, Otter.ai and Gainsight. 162 original roadmap entries now have catalogue candidates, plus the four additional legal apps already in source, yielding 166 unique catalogue apps. The remaining 27 roadmap entries have no confirmed exact match in the reviewed public directory (8 related-only, 19 no exact match); see the reconciliation manifest for their names and reasons. No fake aliases were added.

## Disjoint current action results
| Result | Count |
|---|---:|
| Public documented IDs, all | 23,567 |
| Deprecated (excluded from current outcomes) | 522 |
| Current/nondeprecated IDs | 23,045 |
| Mock read dispatch passed | 6,828 |
| Mock signed approval + write dispatch passed | 7,694 |
| Policy-blocked, refusal verified | 7,773 |
| Runtime protected-field refusal | 72 |
| Missing published input schema | 646 |
| Provider-specific fixture arguments required | 10 |
| Sample input not constructed | 11 |
| Public schema incompatible with model tool constraints | 11 |

14,522 current actions passed synthetic dispatch. The other 8,523 are accounted for (7,845 deliberate blocked/refused, 678 schema or fixture limitations). Current results sum to 23,045. Three public catalogues have expanded lists exceeding compact declared/list totals; 226 current expanded-only IDs are individually marked uncertain within those counts. Excluding them, 22,819 current IDs reconcile unambiguously and 14,394 passed synthetic dispatch. No current ID was silently omitted.

Example provider results (nondeprecated): Gmail 42 mock dispatches / 61 IDs (24 reads, 18 approved writes; 18 blocked; 1 missing public schema), Google Calendar 38 / 47 (7 blocked, 2 missing public schema), Google Meet 20 / 25 (5 blocked), HubSpot 273 / 355, Salesforce 441 / 556. These are synthetic dispatch results, not counts of real enabled account capabilities.

## Changes since Zedue-Final-Audit.zip
1. Exact native vs connected MCP routing, account-bound previews, no silent substitution, explicit ambiguity handling, correct CRM linking intent. System/transactional email kept intact.
2. Real paginated exact tool-ID inventory, schema/approval binding, search and tool availability status; scoped provider-specific safety rules preserved.
3. Gmail tool policy expanded for documented safe operations, with all 61 current IDs individually accounted for.
4. Added Adobe Acrobat Sign, Otter.ai and Gainsight, with provider-specific auth prerequisites and narrow supported action contracts.
5. Fixed credential-policy bypass: plural/compound API key, token and credential operations are blocked; generic structured results redact protected credential material. Exact regression fixtures cover named gaps without loosening safeguards.
6. Added reproducible catalogue collection and offline synthetic audit harness. Raw third-party descriptor snapshots are held out of the mobile source distribution; scripts repopulate them from official public sources. Exact IDs, hashes, outcomes and per-app metrics are bundled.

33 code/test/script files changed, 1,209 additions and 119 removals (net +1,090). No new SQL migrations; 41 total.

## Read the evidence
- `COMPOSIO-TOOL-AUDIT.csv`: exact 23,567-row result table including blocked and pending entries, source URL and per-ID reasons.
- `COMPOSIO-APP-SUMMARY.csv`: 166 app rows.
- `composio-audit/manifest.json` and `verification.json.gz`: original 163-app audit.
- `composio-roadmap-reconciliation/manifest.json` and `verification.json.gz`: three additions plus unavailable original roadmap mapping.
- `composio-audit/verification-method.md`: reproduction procedure and status definitions.
- `PROVIDER-ROUTING-RELEASE.md` and `connected-tool-coverage.md`: initial routing/inventory revision, superseded by the exhaustive counts above.

## Remaining limits and live acceptance gate
The public-doc schemas are reconstructed fixtures, not live schema responses; provider OAuth grants, region, custom auth configurations, upstream schema drift, API quotas and real delivery are still unverified. The 678 documentation/fixture gaps need actual account schema validation or safe specialized inputs, not automatic permission escalation. Current product safety restrictions remain intentionally active. Validate live reads first using an isolated account; test any write only on synthetic data after exact approval and verify actual provider receipt, without customer outreach, accidental sends or charges. No deployment performed.

## Final verification
- Full exhaustive synthetic audit: both strata exit 0 (163 base and 3 additions), all exact IDs reconciled; zero inventory coverage problems.
- Combined targeted regression: 429/429 tests passed in 23 files (exit 0). Existing jsdom scroll restoration warning is nonfatal.
- Project-wide TypeScript: `tsc --noEmit` exit 0, no diagnostics.
- Client and SSR production Vite build: exit 0, deployment packer produced 399 files; existing nonfatal dynamic-import warnings remain. Local artifact only, not deployed.
