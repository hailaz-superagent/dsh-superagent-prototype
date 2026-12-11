/** QQ Source QR binding: starts a host-side session, shows the QR code, and fills the scanned credentials into the card draft. */
import { useEffect, useRef, useState } from 'react'
import type { ApiResponse } from '../app/api.ts'
import type { SourceView } from './api.ts'
import { Button } from './controls.tsx'
import { usePanel } from './provider.tsx'

type BindView = ApiResponse<'GET sources/:id/bind'>
/** The parts of the card's settings draft that this component writes the scanned credentials into. */
export interface QqBindDraft {
  value: SourceView['value']
  edit: (value: SourceView['value']) => void
}
/** How often the panel asks the host whether the scan advanced; the host keeps no stream for one short-lived flow. */
const POLL_MS = 2000

/**
 * Binding block of a QQ Source card: one button opens the scan, the QR image comes from the host, and the credentials of a
 * finished scan are written into the card's own draft, so the Source's ordinary Save applies them and nothing else does.
 */
export function QqBind({ source, draft }: { source: SourceView; draft: QqBindDraft }) {
  const { t, call } = usePanel()
  const [status, setStatus] = useState<BindView>({ state: 'idle' })
  const [busy, setBusy] = useState(false)
  // Polling callbacks write to the draft as it is now rather than as it was when the request started.
  const latest = useRef(draft)
  latest.current = draft
  /** Shows a status, writing credentials into the draft instead of keeping them in component state. */
  const apply = (next: BindView) => {
    const { state, qr, url, error } = next
    if (state === 'ready' && next.appId && next.appSecret) {
      const { value } = latest.current
      latest.current.edit({ ...value, config: { ...value.config, appId: next.appId, appSecret: next.appSecret } })
    }
    // Credentials reach the panel once, so dropping every other field here also drops the secret from this state.
    setStatus({ state, ...qr ? { qr } : {}, ...url ? { url } : {}, ...error ? { error } : {} })
  }
  const start = async () => {
    if (busy) return
    setBusy(true)
    try { apply(await call('POST sources/:id/bind', { id: source.id })) }
    catch (failure) { setStatus({ state: 'failed', error: failure instanceof Error ? failure.message : String(failure) }) }
    finally { setBusy(false) }
  }
  // Poll only while a scan can still make progress, which also stops as soon as the credentials arrive.
  const polling = status.state === 'pending' || status.state === 'expired'
  useEffect(() => {
    if (!polling) return
    let active = true
    const timer = setInterval(() => {
      // A failed poll keeps the shown state: the next poll reports again, and a restart of dsh-superagent must not toast.
      call('GET sources/:id/bind', { id: source.id }).then(next => { if (active) apply(next) }, () => {})
    }, POLL_MS)
    return () => { active = false; clearInterval(timer) }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [polling, call, source.id])
  const { url } = status
  return <div className="dt-field">
    <span className="dt-field-head">{t('qqBindTitle')}</span>
    <p className="dt-hint">{t('qqBindHint')}</p>
    {status.state === 'pending' && status.qr && <img src={status.qr} width={240} height={240} alt={t('qqBindTitle')} />}
    {status.state === 'pending' && !status.qr && !url && <p className="dt-hint">{t('qqBindWaiting')}</p>}
    {status.state === 'pending' && !status.qr && url && <button type="button" className="dt-textlink"
      onClick={() => { window.open(url, '_blank', 'noopener') }}>{t('qqBindOpenLink')}</button>}
    {status.state === 'expired' && <p className="dt-hint">{t('qqBindExpired')}</p>}
    {status.state === 'ready' && <p className="dt-hint">{t('qqBindReady')}</p>}
    {status.state === 'failed' && <p className="dt-error" role="alert">{t('qqBindFailed', { error: status.error ?? '' })}</p>}
    {!polling && status.state !== 'ready' && <div className="dt-row-buttons">
      <Button className={busy ? 'dt-btn-busy' : undefined} disabled={busy} aria-busy={busy} onClick={() => { void start() }}>
        {status.state === 'idle' ? t('qqBindGenerate') : t('qqBindRegenerate')}
      </Button>
    </div>}
  </div>
}
