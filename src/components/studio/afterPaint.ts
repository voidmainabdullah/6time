/**
 * Resolves once the browser has drawn what was just put on the page, so work that follows never holds it back. Where nothing is drawn (a
 * hidden tab, the server, a test) it resolves at once, and never later than `MAX_MS`.
 */
const MAX_MS = 100
export function afterPaint(): Promise<void> {
  if (typeof requestAnimationFrame !== 'function' || typeof document === 'undefined' || document.visibilityState !== 'visible') return Promise.resolve()
  return new Promise((done) => {
    const cap = setTimeout(done, MAX_MS)
    // the frame callback runs just before drawing; the task queued from it runs just after
    requestAnimationFrame(() => setTimeout(() => { clearTimeout(cap); done() }, 0))
  })
}
