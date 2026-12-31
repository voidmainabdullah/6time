# Genius merchant payment workflows

Reviewed December 30, 2026 against the current public Composio Built toolkit inventories and their embedded exact input schemas. These are **merchant receivables workflows through a user's own connected account**, not authority to move money. Native Zedue payment integrations remain separate. No live provider calls, production authorization, settlement, or charges were performed.

| Provider | Permitted reviewed capabilities | Current write support |
|---|---|---|
| Stripe | Invoices, invoice payments, payment links, checkout sessions, payment intents, prices and customer lookup | `STRIPE_CREATE_PAYMENT_LINK`: one fixed inline-price item, quantity 1. Link creation is not payment and the URL is shareable, not recipient-bound. |
| PayPal | Invoices, orders and payments | `PAYPAL_CREATE_INVOICE`: one exact billing recipient and one fixed decimal-price item, a **draft only**, not a payment link and not sent. |
| Razorpay | Payment links, invoices, payments and orders | `RAZORPAY_CREATE_PAYMENT_LINK`: one fixed integer minor-unit amount, selected currency, customer email/E.164 phone, description and unique reference; SMS/email notification and reminders explicitly disabled. |
| Square | Invoices, existing payment links, payments, order and merchant-location lookup | Read-only; the audited Composio catalog has no create payment link or create invoice action. |
| Whop | Payment/membership status and associated product/plan lookup (explicit company for lists) | Read-only; the audited Composio catalog has no checkout/payment-link/draft-invoice creation action. Existing native Whop connector capabilities are separate. |

The policy is an exact allowlist. It rejects ambiguous or opaque amounts, alternate account overrides, arbitrary nested fields, destination/redirect changes, recurring charges, automatic tax/promotion adjustments, additional invoice recipients, notifications, physical card or credential tools, refunds, payouts, transfers, raw proxy/meta-tool execution and bulk actions. The existing account-scoped MCP connection and role/permission guard, live schema, signed one-use approval and approval-time revalidation are still authoritative. No provider operation is retried automatically when its outcome is uncertain.

Financial amounts are bound exactly in the tool arguments reviewed by the user: Stripe and Razorpay use integer currency minor units; PayPal uses a decimal string with explicit currency and provider-specific decimal limits. A generic API-success flag is not accepted as a creation receipt: Stripe requires a typed active hosted link and matching currency; Razorpay requires its typed link and exact amount/currency/reference; PayPal requires a draft invoice resource ID or official self-resource URL. Non-JSON, malformed, hostile URLs, or conflicting receipts remain uncertain and must be checked in the connected app before retrying. Stripe link responses do not include a verified line-item total; read the created link line items to verify the approved amount. A PayPal draft self-resource URL does not independently verify its amount/recipient; fetch the invoice to read those fields. API acceptance does not prove delivery or settlement. An invoice must not be marked paid from a link/draft creation response: read provider status and amount/currency separately and reconcile against the correct CRM record. Never infer settlement from a URL.

## Documentation checked

- [Stripe Composio toolkit and exact schema](https://docs.composio.dev/toolkits/stripe), [Stripe payment link API](https://docs.stripe.com/api/payment-link/create)
- [PayPal Composio toolkit and exact schema](https://docs.composio.dev/toolkits/paypal), [PayPal draft invoice flow](https://developer.paypal.com/invoicing/use-cases/), [PayPal currency codes](https://developer.paypal.com/api/codes/currency)
- [Razorpay Composio toolkit and exact schema](https://docs.composio.dev/toolkits/razorpay), [Razorpay standard payment links](https://razorpay.com/docs/api/payments/payment-links/create-standard)
- [Square Composio toolkit](https://docs.composio.dev/toolkits/square)
- [Whop Composio toolkit](https://docs.composio.dev/toolkits/whop)
