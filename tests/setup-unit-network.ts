// Unit/fixture tests must never contact a real provider or the hosted CRM.
// Individual tests supply their own mocked fetch; the live acceptance scripts
// are separate from this unit harness. Local data/URLs remain usable.
const realFetch = globalThis.fetch
if (typeof realFetch === 'function') {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url)
    if (url.protocol === 'data:' || url.protocol === 'blob:' || url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]') {
      return realFetch(input, init)
    }
    throw new Error('External network is disabled in the unit-test harness; mock the provider response.')
  }) as typeof fetch
}
