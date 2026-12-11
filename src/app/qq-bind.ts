/** QR binding sessions for the QQ Source: one in-memory session per Source, whose credentials never reach the settings store. */
import { createRequire } from 'node:module'
import { startQrConnect, type QrConnectCallbacks, type QrConnectOptions } from '@tencent-connect/qqbot-connector'

/** Starts one connector session and returns its stop function; injectable so tests need neither QQ nor a network. */
export type QrConnectFn = (callbacks: QrConnectCallbacks, options?: QrConnectOptions) => () => void
/** Renders the scanned URL as an image data URL; injectable so tests need no QR encoder. */
export type QrRenderFn = (url: string) => Promise<string>

/** Phase of one Source's binding session. */
export type QqBindState = 'idle' | 'pending' | 'expired' | 'ready' | 'failed'
/**
 * What the panel renders for a binding session: `pending` carries the QR image of a scanned URL (`url` alone when the image
 * could not be rendered, so the panel can offer the link instead), `expired` asks for a new QR code, and `failed` carries
 * the message the connector reported.
 */
export interface QqBindStatus {
  state: QqBindState
  qr?: string
  url?: string
  error?: string
}
/** A status that also carries the scanned credentials, which `status()` returns exactly once. */
export interface QqBindView extends QqBindStatus {
  appId?: string
  appSecret?: string
}

interface Session {
  readonly sourceId: string
  /** Which `start()` created the session; callbacks of a replaced session are ignored. */
  readonly generation: number
  status: QqBindStatus
  /** Credentials of a finished scan, dropped as soon as `status()` handed them to the panel. */
  credentials?: { appId: string; appSecret: string }
  /** Stops the connector polling; kept until the session is cancelled so a finished scan can still be released. */
  stop?: () => void
}

const IDLE: QqBindStatus = { state: 'idle' }
const QR_OPTIONS = { type: 'svg', margin: 1, width: 240 } as const
interface QrEncoder { toString(text: string, options: typeof QR_OPTIONS): Promise<string> }
let encoder: QrEncoder | undefined
// `qrcode` is a CommonJS package; loading it through createRequire keeps module interop out of the host's ESM chain.
const qrEncoder = (): QrEncoder => encoder ??= createRequire(import.meta.url)('qrcode') as QrEncoder
const messageOf = (error: unknown): string => error instanceof Error ? error.message : String(error)

/**
 * Renders a scanned URL as an SVG data URL in the host rather than the browser, so the panel bundle carries no QR library
 * and the encoded input is only ever the URL the connector produced.
 */
export async function renderQrDataUrl(url: string): Promise<string> {
  const svg = await qrEncoder().toString(url, QR_OPTIONS)
  if (typeof svg !== 'string' || !svg.trimStart().startsWith('<svg')) throw new Error('The QR encoder did not return SVG')
  return `data:image/svg+xml;base64,${Buffer.from(svg, 'utf8').toString('base64')}`
}

/**
 * Holds one QR binding session per Source id, created by `start()`, advanced by the connector callbacks, and read by
 * `status()`.
 *
 * Credentials live only in this object's memory: `status()` hands them to the panel once so that the panel's own save
 * (through the settings store) is the only place they are written, and `cancel()` or `dispose()` drops them otherwise.
 * Each `start()` opens a new generation, so callbacks of a session that a later `start()` or `cancel()` replaced cannot
 * move the state the panel reads.
 */
export class QqBindService {
  private readonly sessions = new Map<string, Session>()
  private readonly connect: QrConnectFn
  private readonly renderQr: QrRenderFn
  private generation = 0
  constructor(options: { connect?: QrConnectFn; renderQr?: QrRenderFn } = {}) {
    this.connect = options.connect ?? startQrConnect
    this.renderQr = options.renderQr ?? renderQrDataUrl
  }

  /** Starts, or restarts, the binding session of a Source and returns its first status (never carrying credentials). */
  start(sourceId: string): QqBindStatus {
    this.cancel(sourceId)
    const generation = ++this.generation
    const session: Session = { sourceId, generation, status: { state: 'pending' } }
    this.sessions.set(sourceId, session)
    session.stop = this.connect({
      onQrDisplayed: url => { void this.displayed(session, url) },
      onQrExpired: () => { this.replace(session, { state: 'expired' }) },
      onSuccess: credentials => { this.succeeded(session, credentials) },
      onFailure: error => { this.replace(session, { state: 'failed', error: messageOf(error) }) },
    }, { displayQrCodeToConsole: false, source: 'dsh-superagent' })
    return session.status
  }

  /** Reads the status of a Source, handing out the credentials of a finished scan exactly once. */
  status(sourceId: string): QqBindView {
    const session = this.sessions.get(sourceId)
    if (!session) return IDLE
    const { status, credentials } = session
    if (session.status.state !== 'ready' || !credentials) return status
    // A single delivery keeps the secret out of every later response, including the panel's own polling.
    session.credentials = undefined
    return { ...status, appId: credentials.appId, appSecret: credentials.appSecret }
  }

  /** Stops a Source's session and drops whatever it produced; an unknown Source is already idle. */
  cancel(sourceId: string): void {
    const session = this.sessions.get(sourceId)
    if (!session) return
    this.sessions.delete(sourceId)
    session.credentials = undefined
    session.status = IDLE
    try { session.stop?.() } catch { /* A connector that already stopped cannot fail the panel's request. */ }
  }

  /** Stops every session, which the management routes call when dsh-superagent unregisters them. */
  dispose(): void { for (const sourceId of [...this.sessions.keys()]) this.cancel(sourceId) }

  /** Replaces the status of a session unless a newer session of the same Source owns it by now. */
  private replace(session: Session, status: QqBindStatus): void {
    if (!this.live(session)) return
    session.status = status
  }

  /** Whether this session is still the one a Source id maps to, i.e. its generation was not replaced or cancelled. */
  private live(session: Session): boolean {
    const current = this.sessions.get(session.sourceId)
    return current === session && current.generation === session.generation
  }

  /** Records a displayed QR URL, then its image, ignoring a session that was replaced while the image was rendering. */
  private async displayed(session: Session, url: string): Promise<void> {
    if (!this.live(session)) return
    // Publish the URL first, so the panel has the browser fallback even if the host cannot encode the image.
    session.status = { state: 'pending', url }
    try {
      const qr = await this.renderQr(url)
      this.replace(session, { state: 'pending', qr, url })
    } catch { /* The link stays usable; the panel offers it when no image arrived. */ }
  }

  /** Keeps the credentials of a finished scan until `status()` delivers them. */
  private succeeded(session: Session, credentials: readonly { appId: string; appSecret: string }[]): void {
    const first = credentials[0]
    if (!this.live(session)) return
    if (!first) { this.replace(session, { state: 'failed', error: 'The scan returned no credentials' }); return }
    session.status = { state: 'ready' }
    session.credentials = { appId: first.appId, appSecret: first.appSecret }
  }
}
