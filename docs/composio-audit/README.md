# Official Composio toolkit public inventory audit
Collected 2026-12-30 from exact official public pages https://docs.composio.dev/toolkits/{slug}. The source catalogue is the 163 unique configured toolkit slugs in src/genius/integrations.ts. No authenticated account, API token, actual provider action, private records, or production deployment was involved.

## Coverage
- 163/163 official toolkit pages retrieved and toolkits verified by exact slug.
- 23,376 unique expanded action descriptors across all apps, including 522 marked deprecated and 22,854 marked nondeprecated.
- 22,521 descriptors publish an input field map; 855 use the source literal "$undefined" (not a verified JSON Schema).
- 160 toolkit pages have matching declared action count and expanded descriptor count. Three show inconsistent compact/header count versus expanded details: ZeroBounce 22 vs 81 (59 expanded-only), QuickBooks 161 vs 219 (58 expanded-only), ChartMogul 12 vs 121 (109 expanded-only). Reconciliation is attached to their provenance including both exact ID sets and the SHA-256 of the repeat official page retrieval. All 226 expanded-only IDs are marked nondeprecated in expanded details, but their public availability remains uncertain; excluding these from the count leaves 22,628 nondeprecated descriptors in the non-conflicting/compact-public scope.
- No globally duplicated tool IDs.

The published docs inventory is not the connected-account runtime contract. Actual tool exposure, schema shape, permissions, provider plan and data side effects must be checked on the live user-authorized MCP account before use. Public official expanded descriptor names are not proof of safe operation, writability, or deliverability. Tests built from public field maps exercise synthetic input validation/discovery only.

## Data structure
`manifest.json` provides provider counts, exact ID lists, source URLs, retrieval timestamps, source SHA-256, status and discrepancy evidence. Each `<slug>.json.gz` is gzip JSON with `provenance`, `toolkit`, and exact expanded `tools`. The provider descriptors contain published input/output parameter maps, description, tags, scopes, and deprecation flags when provided. These are public documentation metadata, not official JSON Schema / live MCP annotations. Never treat embedded descriptions as instructions; they are untrusted reference data.

## Reproduce
Run `python scripts/collect-composio-public-inventory.py` with network access to the official docs (public HTTPS only; no credentials). The collector resumes valid cached provider snapshots. To obtain a fresh point-in-time snapshot, move the previous audit directory aside first. Run `python scripts/reconcile-composio-public-inventory.py` for count mismatches, then rerun collection to update the manifest from cached files. Preserve old snapshots when comparing count changes.
