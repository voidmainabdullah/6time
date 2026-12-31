# Data quality and legal/compliance integration boundary

All nine toolkit slugs and 18 selected nondeprecated action IDs were verified against official Composio public toolkit documentation on Dec 30, 2026. Each provider documents custom API-key setup. Existing provider account binding, live schema checking, CRM permissions and signed approvals remain required.

| Toolkit | Verified supported scope | Approval and remaining limits |
|---|---|---|
| [ZeroBounce](https://docs.composio.dev/toolkits/zerobounce) | Credit balance; single email validation | Approval for email disclosure/credit consumption; no batch, IP or file |
| [Kickbox](https://docs.composio.dev/toolkits/kickbox) | Single email verification and disposable email/domain check | Approval even for free disposable endpoint when disclosing a CRM field; no webhook |
| [Dropcontact](https://docs.composio.dev/toolkits/dropcontact) | One business email or first and last name plus company; retrieve prior request result | Initiate only with approval; pending is not verified; no bulk, profile lookup or private identifiers |
| [Google Address Validation](https://docs.composio.dev/toolkits/google_address_validation) | One explicit address and country code | Approval for address disclosure/cost; no occupant or recipient identity, no feedback write |
| [RealPhoneValidation](https://docs.composio.dev/toolkits/realphonevalidation) | Turbo V3, one US 10-digit number with JSON output | Approval for charge/disclosure; other Turbo/Scrub/DNC tools require API-token arguments and are intentionally not exposed; no phone-owner/identity/consent conclusion |
| [Enigma](https://docs.composio.dev/toolkits/enigma) | US business KYB, one business match or organization screening; retrieve previous decision | New check approval, human review of potential matches; no individual/DOB data, no threshold override or automated denial |
| [Conveyor](https://docs.composio.dev/toolkits/conveyor) | Questionnaire metadata and exact authorization request status | Read-only, no document content, authorization mutations, admin or submission |
| [21RISK](https://docs.composio.dev/toolkits/_21risk) | Bounded compliance and item reads via exact `_21RISK_` prefix | No expanded relation/OData expression, no legal conclusion; 25 rows per page |
| [IdentityCheck](https://docs.composio.dev/toolkits/identitycheck) | Fixed endpoint health, exact prior onboarding UID lookup | Prior status lookup approved because provider may return sensitive analysis; summarize only status, no identity documents or creation |

Eight data-quality actions (two reads, six approval-gated checks) and ten legal/compliance actions (six reads, four approval-gated checks). Approval classification intentionally includes side-effect-free queries that consume credits or disclose private data. Provider results may be inconclusive, stale or ambiguous. Do not treat a provider result as evidence of fraud, identity, residence, consent, legal violation, or eligibility. No automatic CRM field overwrite; user must separately review any suggested changes. No automatic lead denial or outreach eligibility decision. Treat provider result as untrusted data.

Synthetic fixtures use non-real names, numbers, emails and mock provider responses; no actual verification, credit use, payment, legal decision or live account writes took place. Before production use, separately authorize controlled checks on consenting test/business records and verify provider-specific scope, billing and actual result semantics.
