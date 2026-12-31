/**
 * Narrow merchant-payment capabilities using exact Composio Built toolkit slugs and public
 * input schemas, reviewed 2026-12-30. These operations never charge, transfer or refund funds.
 * https://docs.composio.dev/toolkits/{stripe,paypal,square,razorpay,whop}
 * The connected account, runtime schema, permissions and one-use signed approval still apply.
 */
export const PAYMENT_TOOLKITS = new Set(['stripe', 'paypal', 'square', 'razorpay', 'whop'])
type ReadContract = { fields: string; required?: string }
const read = (fields: string, required?: string): ReadContract => ({ fields, required })
const readContracts: Readonly<Record<string, ReadContract>> = {
  STRIPE_LIST_INVOICES: read('limit status created customer subscription ending_before starting_after collection_method'),
  STRIPE_GET_INVOICES_INVOICE: read('invoice', 'invoice'),
  STRIPE_GET_INVOICES_INVOICE_LINES: read('limit invoice ending_before starting_after', 'invoice'),
  STRIPE_LIST_PAYMENT_LINKS: read('limit active ending_before starting_after'),
  STRIPE_GET_PAYMENT_LINK: read('payment_link_id', 'payment_link_id'),
  STRIPE_GET_PAYMENT_LINKS_PAYMENT_LINK_LINE_ITEMS: read('limit payment_link ending_before starting_after', 'payment_link'),
  STRIPE_LIST_CHECKOUT_SESSIONS: read('limit status created customer payment_link subscription payment_intent ending_before starting_after customer_details_email'),
  STRIPE_RETRIEVE_CHECKOUT_SESSION: read('session', 'session'),
  STRIPE_GET_CHECKOUT_SESSIONS_SESSION_LINE_ITEMS: read('limit session ending_before starting_after', 'session'),
  STRIPE_LIST_INVOICE_PAYMENTS: read('limit status created invoice ending_before starting_after'),
  STRIPE_GET_INVOICE_PAYMENTS_ID: read('id', 'id'),
  STRIPE_LIST_PAYMENT_INTENTS: read('limit created customer ending_before starting_after'),
  STRIPE_RETRIEVE_PAYMENT_INTENT: read('payment_intent_id', 'payment_intent_id'),
  STRIPE_LIST_CUSTOMERS: read('email limit created ending_before starting_after'),
  STRIPE_RETRIEVE_CUSTOMER: read('customer_id', 'customer_id'),
  STRIPE_LIST_PRICES: read('type limit active created product currency ending_before starting_after'),
  STRIPE_GET_PRICES_PRICE: read('price', 'price'),
  PAYPAL_LIST_INVOICES: read('page page_size total_required'),
  PAYPAL_GET_INVOICE: read('invoice_id', 'invoice_id'),
  PAYPAL_SEARCH_INVOICES: read('page status archived page_size reference currency_code invoice_number recipient_email total_required recipient_last_name recipient_first_name recipient_business_name'),
  PAYPAL_GET_ORDER: read('order_id', 'order_id'),
  PAYPAL_GET_PAYMENT: read('payment_id', 'payment_id'),
  PAYPAL_LIST_PAYMENTS: read('count status end_time start_id start_time start_index'),
  SQUARE_GET_INVOICE: read('invoice_id', 'invoice_id'),
  SQUARE_LIST_INVOICES: read('limit cursor location_id', 'location_id'),
  SQUARE_LIST_PAYMENTS: read('limit cursor end_time begin_time sort_field sort_order location_id offline_end_time is_offline_payment offline_begin_time updated_at_end_time updated_at_begin_time'),
  SQUARE_RETRIEVE_PAYMENT_LINK: read('id', 'id'),
  SQUARE_RETRIEVE_ORDER: read('order_id', 'order_id'),
  SQUARE_LIST_LOCATIONS: read(''),
  SQUARE_RETRIEVE_LOCATION: read('location_id', 'location_id'),
  RAZORPAY_FETCH_ALL_PAYMENT_LINKS: read('to from skip count payment_id reference_id'),
  RAZORPAY_FETCH_A_PAYMENT_LINK: read('plink_id', 'plink_id'),
  RAZORPAY_FETCH_ALL_INVOICES: read('to from skip type count receipt payment_id customer_id'),
  RAZORPAY_FETCH_INVOICE_BY_ID: read('invoice_id', 'invoice_id'),
  RAZORPAY_FETCH_ALL_PAYMENTS: read('to from skip count'),
  RAZORPAY_FETCH_ORDERS: read('skip count receipt authorized to_timestamp from_timestamp'),
  RAZORPAY_FETCH_ORDERS_BY_ID: read('order_id', 'order_id'),
  RAZORPAY_FETCH_PAYMENTS_BY_ORDER: read('order_id', 'order_id'),
  // Require an explicitly selected merchant company for list operations rather than assuming a company.
  WHOP_LIST_PAYMENTS: read('first after order statuses direction company_id currencies product_ids plan_ids created_after created_before include_free', 'company_id'),
  WHOP_RETRIEVE_PAYMENT: read('id', 'id'),
  WHOP_LIST_MEMBERSHIPS: read('first after order plan_ids statuses direction company_id product_ids created_after created_before', 'company_id'),
  WHOP_RETRIEVE_MEMBERSHIP: read('id', 'id'),
  WHOP_LIST_PRODUCTS: read('first after order query direction account_id created_after created_before', 'account_id'),
  WHOP_RETRIEVE_PRODUCT: read('id', 'id'),
  WHOP_RETRIEVE_PLAN: read('id', 'id'),
}
export const documentedPaymentReads = new Set(Object.keys(readContracts))
export const documentedPaymentWrites = new Set([
  'STRIPE_CREATE_PAYMENT_LINK',
  'PAYPAL_CREATE_INVOICE',       // draft, no external notification
  'RAZORPAY_CREATE_PAYMENT_LINK', // notify/remind explicitly disabled
])
type Obj = Record<string, unknown>
const object = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v) && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null)
const text = (v: unknown, max = 200): v is string => typeof v === 'string' && v.length <= max && v.trim().length > 0 && !/[\u0000-\u001f\u007f]/.test(v)
const identifier = (v: unknown, max = 150) => text(v, max) && /^[A-Za-z0-9][A-Za-z0-9_.:-]*$/.test(v) && !v.includes('..') && !/^(https?|file|data|javascript):/i.test(v)
const email = (v: unknown) => text(v, 254) && /^[^\s@<>;,]+@[^\s@<>;,]+\.[^\s@<>;,]+$/.test(v)
const integer = (v: unknown, min: number, max: number) => typeof v === 'number' && Number.isSafeInteger(v) && v >= min && v <= max
const fields = (v: unknown, allowed: string, required = ''): v is Obj => {
  if (!object(v)) return false
  const keys = new Set(allowed ? allowed.split(' ') : [])
  return Object.keys(v).every(k => keys.has(k)) && (!required || required.split(' ').every(k => Object.hasOwn(v, k)))
}
const isoDate = (v: unknown) => text(v, 40) && /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2}))?$/.test(v) && Number.isFinite(Date.parse(v))
const optionalFalse = (v: Obj, key: string) => !Object.hasOwn(v, key) || v[key] === false
const optionalText = (v: Obj, key: string, limit = 200) => !Object.hasOwn(v, key) || text(v[key], limit)
const optionalId = (v: Obj, key: string, limit = 150) => !Object.hasOwn(v, key) || identifier(v[key], limit)
const optionalFieldsFalse = (v: Obj, key: string, child: string) => !Object.hasOwn(v, key) || (fields(v[key], child, child) && v[key][child] === false)
const currency = (v: unknown, upper: boolean) => typeof v === 'string' && (upper ? /^[A-Z]{3}$/ : /^[a-z]{3}$/).test(v)

// Payment links use exact currency subunits; no floating-point amount conversion or hidden adjustments.
// PayPal uses decimal strings, with the provider's documented currency-specific precision.
const paypalCurrencies = new Set('AUD BRL CAD CNY CZK DKK EUR HKD HUF ILS JPY MYR MXN TWD NZD NOK PHP PLN GBP RUB SGD SEK CHF THB USD'.split(' '))
const paypalZeroDecimal = new Set(['HUF', 'JPY', 'TWD'])
function paypalAmount(v: unknown, code: string) {
  if (!text(v, 16) || !paypalCurrencies.has(code)) return false
  const pattern = paypalZeroDecimal.has(code) ? /^\d{1,8}$/ : /^\d{1,8}(?:\.\d{1,2})?$/
  return pattern.test(v) && /[1-9]/.test(v)
}
function validateStripe(a: Obj, fail: (s: string) => void) {
  if (!fields(a,'currency metadata line_items automatic_tax allow_promotion_codes invoice_creation','line_items')) {
    fail('Only a fixed Stripe payment link with explicit inline price data is permitted.'); return
  }
  const lines = a.line_items
  if (!Array.isArray(lines) || lines.length !== 1 || !fields(lines[0], 'quantity price_data', 'quantity price_data') || lines[0].quantity !== 1) {
    fail('line_items: provide exactly one fixed-quantity (1) item, with inline price_data.'); return
  }
  const p = lines[0].price_data
  if (!fields(p, 'currency unit_amount product_data', 'currency unit_amount product_data') ||
      !currency(p.currency, false) || !integer(p.unit_amount, 1, 99_999_999) ||
      !fields(p.product_data, 'name description', 'name') || !text(p.product_data.name, 200) || !optionalText(p.product_data,'description',500)) {
    fail('price_data: specify a positive integer in minor currency units, lowercase currency and an exact product name. Existing price IDs and recurring billing are refused.')
  } else if (Object.hasOwn(a,'currency') && a.currency !== p.currency) fail('currency: must match the inline price currency exactly.')
  if (!optionalFalse(a,'allow_promotion_codes') || !optionalFieldsFalse(a,'automatic_tax','enabled') || !optionalFieldsFalse(a,'invoice_creation','enabled')) fail('Promotions, automatic tax and invoice creation are not permitted on a fixed-amount link.')
  if (Object.hasOwn(a,'metadata') && (!fields(a.metadata,'crm_record_id invoice_number reference_id') || !Object.values(a.metadata).every(v => identifier(v)))) fail('metadata: use only explicit CRM record, invoice or reference identifiers.')
}
function validateRazorpay(a: Obj, fail: (s: string) => void) {
  if (!fields(a, 'amount currency description customer notify reminder_enable reference_id', 'amount currency description customer notify reminder_enable reference_id')) {
    fail('A Razorpay link requires amount, currency, description, exact customer, unique reference, notification settings and reminder setting.'); return
  }
  if (!integer(a.amount,1,999_999_999) || !currency(a.currency,true)) fail('amount: use a positive integer in the currency’s minor units and an uppercase currency code.')
  if (!text(a.description,200) || !identifier(a.reference_id,40)) fail('Provide an exact description and unique reference_id (up to 40 characters).')
  if (!fields(a.customer,'name email contact') || !optionalText(a.customer,'name',100) ||
      (!Object.hasOwn(a.customer,'email') && !Object.hasOwn(a.customer,'contact')) ||
      (Object.hasOwn(a.customer,'email') && !email(a.customer.email)) ||
      (Object.hasOwn(a.customer,'contact') && !(text(a.customer.contact,16) && /^\+[1-9]\d{6,14}$/.test(a.customer.contact)))) {
    fail('customer: provide the exact email or E.164 contact number (and optional name).')
  }
  if (!fields(a.notify,'sms email','sms email') || a.notify.sms !== false || a.notify.email !== false || a.reminder_enable !== false)
    fail('notify.sms, notify.email and reminder_enable must all be false. Creating a link does not authorize sending it.')
}
function validatePaypal(a: Obj, fail: (s: string) => void) {
  if (!fields(a,'detail items primary_recipients configuration','detail items primary_recipients')) {
    fail('Only an exact single-recipient draft PayPal invoice is permitted.'); return
  }
  const d = a.detail
  const code = object(d) && typeof d.currency_code === 'string' ? d.currency_code : ''
  if (!fields(d,'currency_code invoice_number reference note','currency_code') || !paypalCurrencies.has(code) ||
      !optionalId(d,'invoice_number',25) || !optionalId(d,'reference',100) || !optionalText(d,'note',300)) fail('detail: supply an exact supported uppercase PayPal currency and optional invoice reference.')
  const items = a.items
  if (!Array.isArray(items) || items.length !== 1 || !fields(items[0],'name quantity unit_amount description','name quantity unit_amount') ||
      !text(items[0].name,200) || !optionalText(items[0],'description',500) || items[0].quantity !== '1' ||
      !fields(items[0].unit_amount,'currency_code value','currency_code value') ||
      items[0].unit_amount.currency_code !== code || !paypalAmount(items[0].unit_amount.value,code)) fail('items: provide one exact item, quantity "1", same currency and positive decimal amount string with valid currency precision.')
  const recipients = a.primary_recipients
  if (!Array.isArray(recipients) || recipients.length !== 1 || !fields(recipients[0],'billing_info','billing_info') ||
      !fields(recipients[0].billing_info,'email_address first_name last_name business_name','email_address') ||
      !email(recipients[0].billing_info.email_address) ||
      !['first_name','last_name','business_name'].every(k => optionalText((recipients[0] as Obj).billing_info as Obj,k,100))) fail('primary_recipients: exactly one billing-info email is required; additional recipients and shipping details are refused.')
  if (Object.hasOwn(a,'configuration') && (!fields(a.configuration,'allow_tip partial_payment') || !optionalFalse(a.configuration,'allow_tip') ||
      !optionalFieldsFalse(a.configuration,'partial_payment','allow_partial_payment'))) fail('Tips and partial payment changes are not supported in this draft.')
}
function validateRead(tool: string, a: Obj, fail: (s:string) => void) {
  const c = readContracts[tool]
  if (!fields(a,c.fields,c.required)) {
    fail('Use only the reviewed read/filter parameters; include any required resource or merchant ID.'); return
  }
  for (const [k,v] of Object.entries(a)) {
    let ok: boolean
    if (['limit','count','page_size','first'].includes(k)) ok = integer(v,1,100)
    else if (k === 'page') ok = integer(v,1,10000)
    else if (['skip','start_index'].includes(k)) ok = integer(v,0,100000)
    else if (['to','from','to_timestamp','from_timestamp'].includes(k)) ok = integer(v,0,4_294_967_295)
    else if (k === 'authorized') ok = v === 0 || v === 1
    else if (['active','total_required','archived','is_offline_payment','include_free'].includes(k)) ok = typeof v === 'boolean'
    else if (k === 'created') ok = fields(v,'gt gte lt lte') && Object.values(v).every(x => integer(x,0,4_294_967_295))
    else if (['email','recipient_email','customer_details_email'].includes(k)) ok = email(v)
    else if (['begin_time','end_time','start_time','offline_begin_time','offline_end_time','updated_at_begin_time','updated_at_end_time','created_after','created_before'].includes(k)) ok = isoDate(v)
    else if (['currency','currency_code'].includes(k)) ok = currency(v,true) || currency(v,false)
    else if (Array.isArray(v)) {
      ok = ['statuses','status','currencies','product_ids','plan_ids'].includes(k) && v.length > 0 && v.length <= 10 && v.every(x => identifier(x))
    } else if (['cursor','after','before'].includes(k)) ok = text(v,500) && /^[A-Za-z0-9_+/=.:-]+$/.test(v) && !/^(https?|file|data|javascript):/i.test(v)
    else ok = text(v,200) && !/^(https?|file|data|javascript):/i.test(v) && (!/(^id$|_id$|^invoice$|^customer$|^payment_link$|^payment_intent$|^subscription$|^session$|^price$|^product$|_after$|_before$)/.test(k) || identifier(v))
    if (!ok) fail(k+': invalid or excessive filter value.')
  }
}
/** Run for all scoped payment reads and writes, before proposal and again on approved execution. */
export function paymentInputErrors(tool: string, args: unknown): string[] {
  if (!documentedPaymentReads.has(tool) && !documentedPaymentWrites.has(tool)) return ['Payment operation is not in the reviewed allowlist.']
  if (!object(args)) return ['Provide the payment app’s structured tool fields.']
  const errors: string[] = []
  const fail = (s: string) => { if (!errors.includes(s)) errors.push(s) }
  if (documentedPaymentReads.has(tool)) validateRead(tool,args,fail)
  else if (tool === 'STRIPE_CREATE_PAYMENT_LINK') validateStripe(args,fail)
  else if (tool === 'RAZORPAY_CREATE_PAYMENT_LINK') validateRazorpay(args,fail)
  else if (tool === 'PAYPAL_CREATE_INVOICE') validatePaypal(args,fail)
  return errors.slice(0,8)
}
export function paymentToolGuidance(slug: string): string {
  const common = ' Use the connected merchant account and actual provider IDs. Verify settlement from a separate provider read of current status and amount/currency; creating a link or draft does not mean money was received. Never mark a CRM invoice paid based on creation. Do not execute charges, refunds, transfers, payouts, card/credential operations, bulk actions, automatic retries or external notifications.'
  if (slug === 'stripe') return common + ' A fixed Stripe link creates a hosted, shareable checkout URL, not a recipient-bound link or payment. Use one quantity-1 line with exact inline price_data.unit_amount in currency minor units, lowercase currency and product name; no subscriptions, variable quantities, fees, tax, promotions, or alternate payout destination. Show exact amount/currency and chosen merchant before approval; the user must share the link separately.'
  if (slug === 'razorpay') return common + ' Create a fixed payment link only with exact customer email or E.164 contact, integer minor-unit amount, uppercase currency, description and unique reference_id. Set notify.sms=false, notify.email=false and reminder_enable=false. The link is not sent and does not restrict payment to the named recipient.'
  if (slug === 'paypal') return common + ' Only create a DRAFT invoice (not a sent invoice, link or collected payment). Use one known billing email and quantity "1", exact decimal-string unit_amount.value and matching uppercase currency. Use the connected merchant’s default invoicer identity; no sender override, invoice sending, reminders, extra recipients, tips or partial-payment changes.'
  return common + ' The published Composio toolkit does not currently offer a supported payment-link or draft-invoice creation tool. Read existing provider payments, invoices or related records only; do not invent a write.'
}

/** A typed receipt confirms creation only, never collection, delivery or settlement.
 * Unknown/malformed receipts are not safe to replay. The runtime records an uncertain outcome. */
const hostUrl = (value: unknown, hosts: readonly string[]) => {
  if (!text(value, 1500)) return undefined
  try {
    const u = new URL(value)
    return u.protocol === 'https:' && !u.username && !u.password && !u.port && hosts.includes(u.hostname) && u.pathname.length > 1 ? u : undefined
  } catch { return undefined }
}
const receiptId = (value: unknown, pattern: RegExp) => text(value,150) && pattern.test(value)
const providerObject = (value: unknown): Obj | undefined => {
  let current = value
  // Composio's documented output wrapper is {data, successful, error}. Some adapters nest one
  // more result envelope; reject negative status at each level instead of trusting generic success.
  for (let depth=0;depth<3;depth++) {
    if (!object(current) || current.successful === false || current.success === false || current.error) return undefined
    if (Object.hasOwn(current,'data')) { current = current.data; continue }
    if (Object.hasOwn(current,'result')) { current = current.result; continue }
    return current
  }
  return undefined
}
export function paymentWriteAccepted(tool: string, args: unknown, result: string): boolean {
  if (!documentedPaymentWrites.has(tool) || paymentInputErrors(tool,args).length || !object(args)) return false
  let p: Obj | undefined
  try { p = providerObject(JSON.parse(result)) } catch { return false }
  if (!p) return false
  if (tool === 'STRIPE_CREATE_PAYMENT_LINK') {
    const line = (args.line_items as Obj[])[0].price_data as Obj
    return receiptId(p.id,/^plink_[A-Za-z0-9_-]+$/) && p.object === 'payment_link' && p.active === true &&
      p.currency === line.currency && !!hostUrl(p.url,['buy.stripe.com']) &&
      (!Object.hasOwn(p,'amount_total') || p.amount_total === line.unit_amount)
  }
  if (tool === 'RAZORPAY_CREATE_PAYMENT_LINK') {
    const customer = args.customer as Obj
    if (object(p.customer)) {
      if (Object.hasOwn(p.customer,'email') && Object.hasOwn(customer,'email') && p.customer.email !== customer.email) return false
      if (Object.hasOwn(p.customer,'contact') && Object.hasOwn(customer,'contact') && String(p.customer.contact).replace(/^\+/,'') !== String(customer.contact).replace(/^\+/,'')) return false
    }
    return receiptId(p.id,/^plink_[A-Za-z0-9_-]+$/) && !!hostUrl(p.short_url,['rzp.io']) && p.status === 'created' &&
      p.amount === args.amount && p.currency === args.currency && p.reference_id === args.reference_id &&
      (!Object.hasOwn(p,'amount_paid') || p.amount_paid === 0) &&
      (!object(p.notify) || (p.notify.email === false && p.notify.sms === false)) &&
      (!Object.hasOwn(p,'reminder_enable') || p.reminder_enable === false)
  }
  const draftId = (id:unknown) => receiptId(id,/^INV2-[A-Z0-9][A-Z0-9-]+$/)
  const href = hostUrl(p.href,['api.paypal.com','api-m.paypal.com','api.sandbox.paypal.com','api-m.sandbox.paypal.com'])
  const fromHref = href?.pathname.match(/^\/v2\/invoicing\/invoices\/(INV2-[A-Z0-9-]+)$/)?.[1]
  if (!draftId(p.id) && !draftId(fromHref)) return false
  if (Object.hasOwn(p,'status') && p.status !== 'DRAFT') return false
  if (object(p.detail) && p.detail.currency_code !== (args.detail as Obj).currency_code) return false
  if (Array.isArray(p.primary_recipients)) {
    const expected = (args.primary_recipients as { billing_info: Obj }[])[0].billing_info.email_address
    if (p.primary_recipients.length !== 1 || !object(p.primary_recipients[0]) || !object(p.primary_recipients[0].billing_info) || p.primary_recipients[0].billing_info.email_address !== expected) return false
  }
  if (object(p.amount)) {
    const expected = (args.items as { unit_amount: Obj }[])[0].unit_amount
    // Decimal strings are compared as exact fixed-point digits, never binary floating point.
    const equalValue = (a:unknown,b:unknown) => {
      if(typeof a !== 'string' || typeof b !== 'string' || !/^\d{1,8}(?:\.\d{1,2})?$/.test(a) || !/^\d{1,8}(?:\.\d{1,2})?$/.test(b)) return false
      const fixed = (x:string) => { const [whole,fraction=''] = x.split('.'); return BigInt(whole)*100n+BigInt(fraction.padEnd(2,'0')) }
      return fixed(a)===fixed(b)
    }
    if (p.amount.currency_code !== expected.currency_code || !equalValue(p.amount.value,expected.value)) return false
  }
  // The v2 creation endpoint returns a draft invoice ID or self resource link. A later GET must
  // establish current amount/recipient/status; it is never implicitly a paid or sent invoice.
  return true
}
