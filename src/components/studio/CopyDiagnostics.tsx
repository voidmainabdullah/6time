import { useEffect, useRef, useState } from 'react'
import { Activity, Check } from 'lucide-react'
import { diagnosticsText, type CardTimes } from '#/genius/service/turnDiagnostics'
import { copyText } from '#/utils/download'
import { cn } from '#/utils/id'

/** Copies where the time of this request went (times and ids only). Where the browser allows no copying, the text is shown to be copied by hand. */
export function CopyDiagnostics({ card, compact }: { card: CardTimes; /** an icon only, for the one-line card */ compact?: boolean }) {
  const [done, setDone] = useState(false)
  const [text, setText] = useState<string>()
  const box = useRef<HTMLTextAreaElement>(null)
  useEffect(() => { if (!done) return; const t = setTimeout(() => setDone(false), 2000); return () => clearTimeout(t) }, [done])
  useEffect(() => { if (text) box.current?.select() }, [text])
  const copy = async () => {
    // worked out at the click, so a request still running is copied as it is now
    const t = diagnosticsText(card)
    const ok = await copyText(t)
    setDone(ok); setText(ok ? undefined : t)
  }
  const label = done ? 'Diagnostics copied' : 'Copy diagnostics'
  const Icon = done ? Check : Activity
  return (
    <>
      <button
        type="button"
        onClick={() => void copy()}
        aria-label={label}
        title={label}
        data-testid="copy-diagnostics"
        className={cn('inline-flex shrink-0 items-center gap-1.5 rounded-md text-[12px] leading-[18px] text-muted transition-colors hover:bg-subtle hover:text-fg focus-visible:outline focus-visible:outline-2 focus-visible:outline-link', compact ? 'size-6 justify-center' : 'mt-1 ml-[25px] h-7 self-start px-1.5')}
      >
        <Icon size={13} aria-hidden="true" className={done ? 'text-success' : undefined} />
        {!compact && label}
      </button>
      {text && (
        <label className="mt-1 block w-full basis-full text-[12px] text-muted">
          Copying is blocked in this browser. Select the text and copy it:
          <textarea ref={box} readOnly value={text} rows={8} data-testid="diagnostics-text" className="mt-1 w-full rounded-md border border-line bg-surface p-2 font-mono text-[11.5px] text-fg select-text" />
        </label>
      )}
    </>
  )
}
