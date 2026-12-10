/** QQ Source pairing code: the panel asks the host for a one-time code and shows it until the bot uses it or it expires. */
import { useEffect, useState } from 'react'
import type { ApiResponse } from '../app/api.ts'
import type { SourceView } from './api.ts'
import { Button } from './controls.tsx'
import { usePanel } from './provider.tsx'

type PairView = ApiResponse<'GET sources/:id/pair'>
/** Validity the host puts on a code (`PAIRING_TTL_MS` in `sources/qq-pair.ts`); the route returns only the code and its expiry. */
const PAIR_MINUTES = 10
/** How often the panel asks whether the bot used the code; the host keeps no stream for one short-lived flow. */
const POLL_MS = 5000

/** Groups the eight stored characters as `XXXX-XXXX` the way people read them in QQ. */
const grouped = (code: string): string => code.length === 8 ? `${code.slice(0, 4)}-${code.slice(4)}` : code
/** Milliseconds until `expiresAt`, or 0 when the value is missing or unreadable. */
function millisLeft(expiresAt: string | undefined, now: number): number {
  const at = expiresAt ? Date.parse(expiresAt) : Number.NaN
  return Number.isNaN(at) ? 0 : Math.max(0, at - now)
}
/** Counts down as `MM:SS`, so the last minute of a code is visible rather than a rounded guess. */
const clock = (millis: number): string =>
  `${String(Math.floor(millis / 60_000)).padStart(2, '0')}:${String(Math.floor(millis % 60_000 / 1000)).padStart(2, '0')}`

/**
 * Pairing block of a QQ Source card: the host issues one code per click and stores it in the Source's own KV entry, the
 * panel only shows it, and the bot that receives it in QQ admits the sender.
 */
export function QqPair({ source }: { source: SourceView }) {
  const { t, call } = usePanel()
  const [status, setStatus] = useState<PairView>({})
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string>()
  // Ticks while a code is live, so the countdown reaches zero and the card offers a new code without a reload.
  const [now, setNow] = useState(() => Date.now())
  const remaining = millisLeft(status.expiresAt, now)
  const used = !!status.usedAt
  const expired = !!status.code && !used && remaining === 0
  const live = !!status.code && !used && !expired
  // Read the current code when the card opens; a failure leaves the block as it was, since nothing was asked for yet.
  useEffect(() => {
    let active = true
    call('GET sources/:id/pair', { id: source.id }).then(next => { if (active) setStatus(next) }, () => {})
    return () => { active = false }
  }, [call, source.id])
  useEffect(() => {
    if (!live) return
    const timer = setInterval(() => { setNow(Date.now()) }, 1000)
    return () => { clearInterval(timer) }
  }, [live])
  // A used code is the bot's answer, and the only way the panel learns it is by asking again.
  useEffect(() => {
    if (!live) return
    let active = true
    const timer = setInterval(() => {
      call('GET sources/:id/pair', { id: source.id }).then(next => { if (active) setStatus(next) }, () => {})
    }, POLL_MS)
    return () => { active = false; clearInterval(timer) }
  }, [live, call, source.id])
  const generate = async () => {
    if (busy) return
    setBusy(true)
    try {
      const issued = await call('POST sources/:id/pair', { id: source.id })
      setStatus(issued)
      setFailure(undefined)
      setNow(Date.now())
    } catch (error) {
      setFailure(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }
  return <div className="dt-field">
    <span className="dt-field-head">{t('qqPairTitle')}</span>
    <p className="dt-hint">{t('qqPairHint')}</p>
    {live && status.code && <p className="dt-pair-code">{grouped(status.code)}</p>}
    {live && <p className="dt-hint">{t('qqPairValidFor', { minutes: PAIR_MINUTES })} · {t('qqPairRemaining', { time: clock(remaining) })}</p>}
    {live && <p className="dt-hint">{t('qqPairSendHint')}</p>}
    {expired && <p className="dt-hint">{t('qqPairExpired')}</p>}
    {used && <p className="dt-hint">{t('qqPairUsed')}</p>}
    {failure && <p className="dt-error" role="alert">{t('qqPairFailed', { error: failure })}</p>}
    {!live && <div className="dt-row-buttons">
      <Button className={busy ? 'dt-btn-busy' : undefined} disabled={busy} aria-busy={busy} onClick={() => { void generate() }}>
        {status.code ? t('qqPairRegenerate') : t('qqPairGenerate')}
      </Button>
    </div>}
  </div>
}
