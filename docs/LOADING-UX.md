# Loading and retry UX

- Initial authenticated and public reads show reserved, neutral skeletons; no pretend percentages, no minimum visible delay. Background refreshes keep the previous same-query result, with an explicit refreshing status and a manual retry when a transient network failure occurs.
- The scope of displayed data includes the request path and signed-in account. Changed requests abort and stale responses are ignored. Permission/session/setup refusals do not retain results. Read-only requests have a 30-second deadline and deduplicated manual refresh; write operations and existing auth renewal rules are not replayed by this layer.
- Empty CRM lists are not presented as confirmed empty until the initial cloud sync settles. Existing cached records remain visible. Embedded previews own their separate load lifecycle. First boot uses the brand mark with descriptive status text; route pending reserves a real layout and does not hold finished content artificially.
- One polite atomic status announces loading. Skeleton shapes and decorative spinners are hidden from assistive technology, and reduced-motion disables their animation. Retry states use plain-language errors.

Design basis: [empirical mobile waiting-indicator study](https://www.mdpi.com/2076-3417/15/12/6717) supports measured feedback rather than promising faster execution; [React Suspense guidance](https://react.dev/reference/react/Suspense) favors preserving revealed content during transitions; [web.dev CLS guidance](https://web.dev/articles/optimize-cls) recommends reserved layout space; [W3C ARIA22](https://www.w3.org/WAI/WCAG22/Techniques/aria/ARIA22) describes polite atomic status updates.

This does not establish that every third-party call or every possible page has been verified under production conditions. Local fixtures and real browser/provider staging verification are separate.
