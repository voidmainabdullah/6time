import { describe, expect, it } from 'vitest'
import { PAYMENT_TOOLKITS, documentedPaymentReads, documentedPaymentWrites, paymentInputErrors, paymentToolGuidance, paymentWriteAccepted } from '#/server/genius/paymentToolPolicy'
import { directTool, safeRead } from '#/server/genius/externalPolicy'

const stripe = () => ({
  line_items: [{ quantity: 1, price_data: { currency: 'usd', unit_amount: 12500, product_data: { name: 'Invoice INV-42' } } }],
  metadata: { crm_record_id: 'rec_42' },
})
const razorpay = () => ({
  amount: 12500, currency: 'INR', description: 'Invoice INV-42', customer: { email: 'buyer@example.com' },
  reference_id: 'inv-42-01', notify: { sms: false, email: false }, reminder_enable: false,
})
const paypal = () => ({
  detail: { currency_code: 'USD', invoice_number: 'INV-42' },
  primary_recipients: [{ billing_info: { email_address: 'buyer@example.com' } }],
  items: [{ name: 'Invoice INV-42', quantity: '1', unit_amount: { currency_code: 'USD', value: '125.00' } }],
  configuration: { allow_tip: false, partial_payment: { allow_partial_payment: false } },
})
describe('merchant payment capability allowlist', () => {
  it('uses only five exact connected toolkit slugs and exactly three documented non-charge writes', () => {
    expect([...PAYMENT_TOOLKITS]).toEqual(['stripe','paypal','square','razorpay','whop'])
    expect([...documentedPaymentWrites].sort()).toEqual(['PAYPAL_CREATE_INVOICE','RAZORPAY_CREATE_PAYMENT_LINK','STRIPE_CREATE_PAYMENT_LINK'])
    expect(documentedPaymentReads.size).toBeGreaterThan(30)
    for(const tool of documentedPaymentReads) {
      const slug = tool.split('_')[0].toLowerCase()
      expect(directTool(slug, tool)).toBe(true)
      expect(safeRead(slug, tool)).toBe(true)
      expect(safeRead(slug, tool, false)).toBe(false)
    }
    for(const tool of documentedPaymentWrites) {
      const slug = tool.split('_')[0].toLowerCase()
      expect(directTool(slug, tool)).toBe(true)
      // A provider's incorrect read-only annotation can never turn a payment write into a read.
      expect(safeRead(slug, tool, true)).toBe(false)
    }
  })
  it.each([
    ['stripe','STRIPE_CREATE_CHARGE'], ['stripe','STRIPE_CREATE_REFUND'], ['stripe','STRIPE_CREATE_TRANSFER'],
    ['stripe','STRIPE_PAY_INVOICE'], ['stripe','STRIPE_CREATE_PAYMENT_INTENT'], ['stripe','STRIPE_LIST_CUSTOMER_CARDS'],
    ['paypal','PAYPAL_AUTHORIZE_ORDER'], ['paypal','PAYPAL_SEND_INVOICE'], ['paypal','PAYPAL_CHARGE_PAYMENT_METHOD'],
    ['paypal','PAYPAL_CREATE_PAYMENT'], ['paypal','PAYPAL_GENERATE_CLIENT_TOKEN'], ['square','SQUARE_CREATE_PAYMENT_LINK'],
    ['square','SQUARE_PAY_ORDER'], ['square','SQUARE_CREATE_CARD'], ['square','SQUARE_LIST_CARDS'],
    ['square','SQUARE_CREATE_INVOICE'], ['razorpay','RAZORPAY_CANCEL_PAYMENT_LINK'], ['razorpay','RAZORPAY_NOTIFY_PAYMENT_LINK'],
    ['razorpay','RAZORPAY_LIST_FUND_ACCOUNTS'], ['whop','WHOP_CREATE_CHECKOUT_CONFIGURATION'], ['whop','WHOP_CREATE_PRODUCT'],
    ['whop','WHOP_LIST_PAYMENT_METHODS'], ['whop','WHOP_CREATE_ACCESS_TOKEN'], ['stripe','STRIPE_MADE_UP_READ'],
  ])('refuses dangerous or absent operations: %s %s', (slug,tool) => {
    expect(directTool(slug,tool)).toBe(false)
    expect(safeRead(slug,tool,true)).toBe(false)
    expect(paymentInputErrors(tool,{}).length).toBeGreaterThan(0)
  })
  it('protects exact read fields, page size, scope and resource identity', () => {
    expect(paymentInputErrors('STRIPE_LIST_INVOICES',{limit:30,status:'paid',created:{gte:1700000000}})).toEqual([])
    expect(paymentInputErrors('STRIPE_GET_PAYMENT_LINK',{payment_link_id:'plink_42'})).toEqual([])
    expect(paymentInputErrors('PAYPAL_SEARCH_INVOICES',{recipient_email:'buyer@example.com',page_size:25,status:['PAID']})).toEqual([])
    expect(paymentInputErrors('SQUARE_LIST_INVOICES',{location_id:'L123',limit:20})).toEqual([])
    expect(paymentInputErrors('RAZORPAY_FETCH_A_PAYMENT_LINK',{plink_id:'plink_42'})).toEqual([])
    expect(paymentInputErrors('WHOP_LIST_PAYMENTS',{company_id:'biz_42',first:20,statuses:['paid']})).toEqual([])
    expect(paymentInputErrors('WHOP_LIST_PAYMENTS',{first:20})).not.toEqual([])
    expect(paymentInputErrors('SQUARE_LIST_INVOICES',{limit:20})).not.toEqual([])
    expect(paymentInputErrors('STRIPE_LIST_INVOICES',{limit:5000})).not.toEqual([])
    expect(paymentInputErrors('STRIPE_GET_PAYMENT_LINK',{payment_link_id:'https://evil.example'})).not.toEqual([])
    expect(paymentInputErrors('STRIPE_RETRIEVE_PAYMENT_INTENT',{payment_intent_id:'pi_42',client_secret:'secret'})).not.toEqual([])
    expect(paymentInputErrors('STRIPE_GET_PAYMENT_LINK',{payment_link_id:'plink_42',expand:['customer.payment_methods']})).not.toEqual([])
    expect(paymentInputErrors('SQUARE_LIST_PAYMENTS',{location_id:'L123',last_4:'1234'})).not.toEqual([])
    expect(paymentInputErrors('WHOP_LIST_PAYMENTS',{company_id:'biz_42',connected_account_id:'ca_other'})).not.toEqual([])
  })
})
describe('payment write fields are fixed and explicitly reviewed', () => {
  it('accepts a fixed Stripe link and retains every field exactly, never a payment', () => {
    const a = stripe(), snapshot = structuredClone(a)
    expect(paymentInputErrors('STRIPE_CREATE_PAYMENT_LINK',a)).toEqual([])
    expect(a).toEqual(snapshot)
    expect(paymentToolGuidance('stripe')).toContain('shareable checkout URL')
    expect(paymentToolGuidance('stripe')).toContain('not a recipient-bound link')
  })
  it.each([
    {line_items:[{quantity:1,price:'price_opaque'}]},
    {line_items:[{quantity:2,price_data:{currency:'usd',unit_amount:12500,product_data:{name:'Item'}}}]},
    {line_items:[{quantity:1,price_data:{currency:'usd',unit_amount:12.5,product_data:{name:'Item'}}}]},
    {line_items:[{quantity:1,price_data:{currency:'usd',unit_amount:0,product_data:{name:'Item'}}}]},
    {line_items:[{quantity:1,price_data:{currency:'usd',unit_amount:12500,recurring:{interval:'month'},product_data:{name:'Item'}}}]},
    {currency:'eur'}, {transfer_data:{destination:'acct_other'}}, {application_fee_amount:1000},
    {after_completion:{type:'redirect',redirect:{url:'https://evil.example'}}},
    {allow_promotion_codes:true}, {automatic_tax:{enabled:true}}, {invoice_creation:{enabled:true}},
    {metadata:{recipient_email:'buyer@example.com'}},
  ])('blocks variable, recurring, redirecting or remapped Stripe link fields: %j', (patch) => {
    expect(paymentInputErrors('STRIPE_CREATE_PAYMENT_LINK',{...stripe(),...patch})).not.toEqual([])
  })
  it('accepts one exact Razorpay link without sending or reminders', () => {
    const a=razorpay(), before=structuredClone(a)
    expect(paymentInputErrors('RAZORPAY_CREATE_PAYMENT_LINK',a)).toEqual([])
    expect(a).toEqual(before)
    expect(paymentInputErrors('RAZORPAY_CREATE_PAYMENT_LINK',{...a,customer:{contact:'+923001234567'}})).toEqual([])
  })
  it.each([
    {notify:{sms:true,email:false}}, {notify:{email:false}}, {reminder_enable:true},
    {customer:{email:'one@example.com,two@example.com'}}, {customer:{contact:'03001234567'}}, {customer:{}},
    {amount:-1}, {amount:12.99}, {currency:'inr'}, {reference_id:''}, {callback_url:'https://evil.example'},
    {notes:{bank_account:'foo'}}, {accept_partial:true}, {upi_link:true},
  ])('blocks Razorpay notification, destination and amount deviations: %j', (patch) => {
    expect(paymentInputErrors('RAZORPAY_CREATE_PAYMENT_LINK',{...razorpay(),...patch})).not.toEqual([])
  })
  it('allows an exact PayPal draft only, including the currency precision rules', () => {
    const a=paypal(), before=structuredClone(a)
    expect(paymentInputErrors('PAYPAL_CREATE_INVOICE',a)).toEqual([])
    expect(a).toEqual(before)
    const yen={...a,detail:{currency_code:'JPY'},items:[{...a.items[0],unit_amount:{value:'125',currency_code:'JPY'}}]}
    expect(paymentInputErrors('PAYPAL_CREATE_INVOICE',yen)).toEqual([])
    expect(paymentToolGuidance('paypal')).toContain('DRAFT invoice')
    expect(paymentToolGuidance('square')).toContain('does not currently offer')
    expect(paymentToolGuidance('whop')).toContain('does not currently offer')
    expect(paymentInputErrors('PAYPAL_CREATE_INVOICE',{...yen,items:[{...yen.items[0],unit_amount:{value:'125.01',currency_code:'JPY'}}]})).not.toEqual([])
  })
  it.each([
    {primary_recipients:[]}, {primary_recipients:[{billing_info:{email_address:'one@example.com'}},{billing_info:{email_address:'two@example.com'}}]},
    {additional_recipients:['someone@example.com']}, {invoicer:{email_address:'different-merchant@example.com'}},
    {items:[{name:'Item',quantity:'2',unit_amount:{currency_code:'USD',value:'125.00'}}]},
    {items:[{name:'Item',quantity:'1',unit_amount:{currency_code:'EUR',value:'125.00'}}]},
    {items:[{name:'Item',quantity:'1',unit_amount:{currency_code:'USD',value:'0.00'}}]},
    {amount:{currency_code:'USD',value:'1000.00'}}, {configuration:{allow_tip:true}},
    {configuration:{partial_payment:{allow_partial_payment:true}}},
  ])('blocks draft data that could change amount, sender, recipient or settlement: %j', (patch) => {
    expect(paymentInputErrors('PAYPAL_CREATE_INVOICE',{...paypal(),...patch})).not.toEqual([])
  })
})

describe('typed payment creation receipts are never settlement receipts', () => {
 const wrapped = (data: unknown) => JSON.stringify({successful:true, data})
 it('requires the exact Stripe hosted link receipt, not generic success or a hostile URL', () => {
   const receipt={id:'plink_42',object:'payment_link',active:true,currency:'usd',url:'https://buy.stripe.com/test_abc'}
   expect(paymentWriteAccepted('STRIPE_CREATE_PAYMENT_LINK',stripe(),wrapped(receipt))).toBe(true)
   expect(paymentWriteAccepted('STRIPE_CREATE_PAYMENT_LINK',stripe(),wrapped({}))).toBe(false)
   expect(paymentWriteAccepted('STRIPE_CREATE_PAYMENT_LINK',stripe(),wrapped({...receipt,url:'https://buy.stripe.com.evil.example/test'}))).toBe(false)
   expect(paymentWriteAccepted('STRIPE_CREATE_PAYMENT_LINK',stripe(),wrapped({...receipt,currency:'eur'}))).toBe(false)
   expect(paymentWriteAccepted('STRIPE_CREATE_PAYMENT_LINK',stripe(),wrapped({...receipt,amount_total:100}))).toBe(false)
 })
 it('requires exact Razorpay link ID, reference, amount and currency, no notification or payment result', () => {
   const receipt={id:'plink_42',short_url:'https://rzp.io/i/abc',status:'created',amount:12500,currency:'INR',reference_id:'inv-42-01',amount_paid:0,notify:{email:false,sms:false},reminder_enable:false}
   expect(paymentWriteAccepted('RAZORPAY_CREATE_PAYMENT_LINK',razorpay(),wrapped(receipt))).toBe(true)
   for(const patch of [{amount:1000},{currency:'USD'},{reference_id:'another'},{amount_paid:12500},{notify:{email:true,sms:false}},{status:'paid'}]) expect(paymentWriteAccepted('RAZORPAY_CREATE_PAYMENT_LINK',razorpay(),wrapped({...receipt,...patch}))).toBe(false)
 })
 it('recognizes PayPal draft ID or official self URL only, not a sent/paid invoice or conflicting receipt', () => {
   const receipt={id:'INV2-ABC-DEF',status:'DRAFT',detail:{currency_code:'USD'},amount:{currency_code:'USD',value:'125.00'},primary_recipients:[{billing_info:{email_address:'buyer@example.com'}}]}
   expect(paymentWriteAccepted('PAYPAL_CREATE_INVOICE',paypal(),wrapped(receipt))).toBe(true)
   expect(paymentWriteAccepted('PAYPAL_CREATE_INVOICE',paypal(),wrapped({href:'https://api-m.paypal.com/v2/invoicing/invoices/INV2-ABC-DEF'}))).toBe(true)
   for(const patch of [{status:'PAID'},{status:'SENT'},{amount:{currency_code:'USD',value:'100.00'}},{primary_recipients:[{billing_info:{email_address:'other@example.com'}}]}]) expect(paymentWriteAccepted('PAYPAL_CREATE_INVOICE',paypal(),wrapped({...receipt,...patch}))).toBe(false)
   expect(paymentWriteAccepted('PAYPAL_CREATE_INVOICE',paypal(),wrapped({href:'https://evil.example/v2/invoicing/invoices/INV2-ABC-DEF'}))).toBe(false)
   expect(paymentWriteAccepted('PAYPAL_CREATE_INVOICE',paypal(),JSON.stringify({successful:false,data:receipt}))).toBe(false)
 })
})
