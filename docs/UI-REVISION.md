# Zedue UI and Genius interaction release candidate

This revision builds on the earlier recurring-sales runtime upgrade. No real deployment, provider authorization, production database migration, or external messaging was performed.

## Before and after

| Before | After |
|---|---|
| Mixed purple branding and decorative background glows | Neutral shadcn-style semantic tokens, a pure white (#FFFFFF) app, surfaces and Studio shell in light mode (the subsequent rail update uses #F8F8F8 for the collapsible sidebar and #000000 for the reference-matched icon rail), and a matching dark theme. Local Inter variable font. Decorative color washes removed. |
| Existing branded main blue actions | The primary Button's existing blue fill, border, size and style are retained. |
| Genius prompt had a decorative glowing border and theme-inverted send action | Reference-inspired rounded, bordered composer with quiet toolbar, separate mic and blue circular send/stop action in both themes, actual drag-and-drop attachments and retained module/app shortcuts. |
| Two visually disconnected Studio panels | Shared neutral Studio workbench, integrated toolbar and framed rounded live/generated preview. Existing resizing, collapse, selection, mobile switch and iframe contracts retained. |
| Most Genius MCP cards rendered app names without logos | All 163 MCP candidates & 168 distinct brand keys including connector aliases have local, real SVG artwork; examples include Salesforce, Gmail, Outlook, HubSpot, Slack and Microsoft Teams. Provider logo source records are in integration-brand-sources.json. |
| Agent management exposed in the extra-pages menu | Agents entry removed, saved Agents shortcuts discarded, direct /agents route redirected to Overview. The engine was not removed or changed; hiding its page is not an API access-control policy. |
| An explicit request to connect a disconnected app required leaving Genius | Deterministic, workspace-bound chat Connect card, read-only availability check and explicit user-click authorization through existing Composio API. Discuss Only, stale workspace, already connected, disabled, unsupported and ambiguous cases fail safely. |
| Browser-native speech recognition only | Deepgram Nova-3 multilingual speech-to-text, server-only key, authenticated endpoint, bounded local recording, explicit submit, cancel and failure states, WAV validation, short-lived request receipt and rate guards. Transcripts enter the editable draft, never automatically send a message. |

## Configure voice

Add `DEEPGRAM_API_KEY` to the server environment as described in [SETUP.md](SETUP.md). Do not use a VITE_ prefix or commit the secret. The endpoint requires signed-in Genius access, HTTPS (or localhost), microphone permission, and a browser that supports MediaRecorder and Web Audio. Test speech-to-text in a staging account with your key before enabling it for preusers. No genuine recording or provider API key was accessed in testing. Isolate-local limits and receipts are not durable across Worker restarts; account-wide quota protection must be verified before broad release.

## Design and attribution

Shadcn's New York v4 card primitive was vendored and adapted to the existing component API; existing controls follow its neutral semantic variable scheme (https://ui.shadcn.com/docs/theming and https://ui.shadcn.com/docs/components/card). There is no new UI runtime dependency. Existing layouts and navigation were restyled rather than rewritten. The 163-app catalogue combines the supplied 159-app snapshot and four verified legal/compliance candidates, not a claim that every connected provider account is already enabled. Provider marks are locally loaded SVG images, never rendered as arbitrary HTML. Trademarks remain their respective owners; verify the applicable brand-use terms prior to public release.

The static visual-review fixture exercises actual UI component markup with synthetic data. Browser screenshot verification and live provider authorization are separate gates. No outer background or third-party project content from the reference screenshots was copied into the application.

## Verification record
- Combined UI, navigation, dashboard, app-connect, dictation, and workflow-embed regression run: **109 passed**, 1 opt-in visual fixture skipped. The visual fixture was separately run and rendered both themes.
- After final composer adjustments, the focused UI and mic rerun passed **8/8**.
- The provider redirect regression rerun passed **7/7** (including a new test that a redirected provider never receives a forwarded credential).
- All 168 locally bundled logo files parse as true SVG, with no embedded raster or script elements. The main light canvas, surface, composer and Studio shell tokens are exactly #FFFFFF. The collapsible sidebar uses #F8F8F8 and the outer icon rail matches the reference #000000.
- Client/server production builds succeeded before the final pure-white palette and provider redirect refinement. The final build and project-wide typecheck subsequently passed; no live API key or actual audio was used.
- Final pure-white client and server production build **passed**; the bundled server uses manual redirect refusal for Deepgram and the browser JavaScript contains neither the provider API URL nor the key environment variable.
- Final pure-white/UI rerun **6/6 passed**; 111 distinct targeted tests passed across combined and incremental regression runs. The complete repository suite was not run.
- No visual-editor inspector (typography, spacing, margin, padding) was added to Genius Studio. Only presentation of the existing chat, preview and toolbars changed.
