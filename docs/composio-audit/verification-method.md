# Genius Composio tool inventory and synthetic execution audit

The public documentation snapshots and their manifest are inputs, not live OAuth or API credentials. The verification report is an independent per-ID result, not proof that a live provider accepts that operation.

## Reproduce offline

From the project root with development dependencies installed:

```sh
COMPOSIO_AUDIT_WORKERS=6 node scripts/run-composio-audit.mjs
COMPOSIO_DOC_AUDIT_DIR=docs/composio-roadmap-reconciliation COMPOSIO_AUDIT_WORKERS=2 node scripts/run-composio-audit.mjs
```

Each run clears the external MCP/configured Composio API environment, uses a paginated synthetic connected account, and forbids external web requests. The resulting `verification.json.gz` in each directory contains one row per documented ID (`byProvider[].tools[]`) and disjoint summary counts. The test uses the real MCP inventory/search and approval/dispatch code; the provider response and receipt store are mocked. Initial full inventory routes use a generic synthetic schema; each action fixture uses a reconstructed *public documentation* field map, never a claimed live schema. Where available, provider-specific synthetic argument examples reflect existing tested policies and contain no real customer data.

## Reading outcomes

- `read_mock_dispatched`: permitted read action completed a mocked dispatch.
- `signed_write_mock_dispatched`: write completed a signed mock review/confirmation and mock dispatch; unapproved dispatch and Discuss Only are denied in the test path.
- `blocked_refused`: existing product safety policy denied the action; inventory still identifies it.
- `runtime_protected_field_refused`: reconstructed fixture requires a protected identity, credentials, or transport/session override that runtime guard refuses.
- `no_public_parameter_schema`: public snapshot does not publish an input map, so argument compatibility is unproven.
- `fixture_needs_provider_specific_arguments`, `fixture_input_not_constructed`, `unsupported_documented_schema`: documentation shape, synthetic fixture, or safety requirements did not permit successful exercise; these need separate verification, not a bypass.

`deprecated` and `expandedOnly` flags identify noncurrent and uncertain public-catalog IDs. Reconciled current totals exclude both. A policy candidate is not necessarily a successful mock fixture. No mock count implies live provider availability, live OAuth scope grants, provider-side validation, API rate limits, data mutation, or network success.

The mobile-sized source distribution intentionally contains manifests, verification reports, and collection/reconciliation scripts, but omits the bulky third-party public descriptor snapshots. The archived report remains inspectable without them. To run a new audit, first regenerate snapshots using `scripts/collect-composio-public-inventory.py` and `scripts/reconcile-composio-public-inventory.py` (public documentation access is required for that separate collection step). A later collection can legitimately differ from this dated snapshot when provider documentation changes.
