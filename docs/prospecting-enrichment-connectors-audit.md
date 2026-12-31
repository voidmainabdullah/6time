# Prospecting and enrichment connector checkpoint

Verified the nine current public Composio toolkit inventories. Credit-using lookups are treated as external approval actions even when upstream describes them as read-only. Own stored records and authorized LinkedIn exact IDs are separate read operations. All tests are synthetic; no provider credit was spent or live account accessed.

| Provider | Selected documented fixture | Scope/limits |
| --- | --- | --- |
| [Apollo](https://docs.composio.dev/toolkits/apollo) | APOLLO_PEOPLE_ENRICHMENT | Exact professional identity and business domain/work email; organization enrichment and owned record reads. Custom API-key access and plan gating. |
| [Clay](https://docs.composio.dev/toolkits/clay) | CLAY_SEARCH_PEOPLE_OR_COMPANIES | One explicit business target and provider schema accepting a one-result limit. No arbitrary routine or batch. API key. |
| [ZoomInfo](https://docs.composio.dev/toolkits/zoominfo) | ZOOMINFO_ENRICH_CONTACT | Single precise contact or company target; no intent tracking or bulk. Custom OAuth authorization. |
| [Hunter](https://docs.composio.dev/toolkits/hunter) | HUNTER_EMAIL_FINDER | Exact professional name/company domain, single work email verification or company lookup. API key. No domain enumeration or campaigns. |
| [Lusha](https://docs.composio.dev/toolkits/lusha) | LUSHA_ENRICH_CONTACTS | Single target only, including single-item arrays if required by schema. API key. |
| [LinkedIn](https://docs.composio.dev/toolkits/linkedin) | LINKEDIN_GET_COMPANY_INFO | Authorized exact company/profile ID only; no prospect scraping, messaging, posts or arbitrary people search. OAuth scopes and account access apply. |
| [LeadIQ](https://docs.composio.dev/toolkits/leadiq) | LEADIQ_SEARCH_PEOPLE | One professional target, provider schema must support one-result limit. API key. |
| [Crunchbase](https://docs.composio.dev/toolkits/crunchbase) | CRUNCHBASE_GET_ENTITY | Exact organization identifier and organization entity collection only, approval required (Enterprise API entitlement). API key. |
| [FullEnrich](https://docs.composio.dev/toolkits/fullenrich) | FULLENRICH_LOOKUP_PEOPLE | One exact business target only; no reverse email identity resolution, bulk actions or automatic background jobs. API key. |

Existing private connection scope, authenticated workspace permission, current provider schema/version, approval fingerprint and receipt gates remain unchanged. Local guard refuses personal webmail, sensitive attributes, multi-target arrays, arbitrary URLs/external destinations and pagination. Structured private fields are removed from provider results; unstructured results are withheld rather than claiming verification. Provider results are leads/candidates, not proof of identity, accuracy or permission to contact. Update a CRM record only with a separately approved exact field/value binding after identity confirmation; the external enrichment alone does not update CRM. Actual entitlement, API cost/credit, current live schema, and provider result correctness remain unverified. No bulk scraping, campaigns, contact sends, credential operations or migrations.
