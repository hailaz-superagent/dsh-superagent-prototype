/** QR binding of the QQ Source: its state machine, driven by injected connector callbacks, and its three management routes. */
import type { QrConnectCallbacks, QrConnectOptions } from '@tencent-connect/qqbot-connector'
import { expect, it, vi } from 'vitest'
import { registerHttp, type HttpHost } from '../src/app/http.ts'
import { QqBindService, renderQrDataUrl, type QrConnectFn, type QrRenderFn } from '../src/app/qq-bind.ts'

interface Started { callbacks: QrConnectCallbacks; options: QrConnectOptions | undefined; stopped: number }
/** A connector stand-in that records the sessions it opened, so a test can fire their callbacks by hand. */
function fakeConnect() {
  const started: Started[] = []
  const connect: QrConnectFn = (callbacks, options) => {
    const session: Started = { callbacks, options, stopped: 0 }
    started.push(session)
    return () => { session.stopped++ }
  }
  return { started, connect }
}
/** A QR renderer stand-in: fast, offline, and still prefixed like the real SVG data URL. */
const renderQr: QrRenderFn = async url => `data:image/svg+xml;base64,${Buffer.from(`<svg data-url="${url}"></svg>`).toString('base64')}`

it('shows a pending session with the QR image the host rendered, without printing it to the console', async () => {
  const { started, connect } = fakeConnect()
  const service = new QqBindService({ connect, renderQr })
  expect(service.start('qq')).toEqual({ state: 'pending' })
  started[0]!.callbacks.onQrDisplayed?.('https://q.qq.com/connect?token=t1')
  await vi.waitFor(() => expect(service.status('qq').qr).toMatch(/^data:image\/svg\+xml;base64,/))
  expect(service.status('qq')).toMatchObject({ state: 'pending', url: 'https://q.qq.com/connect?token=t1' })
  expect(started[0]!.options).toMatchObject({ displayQrCodeToConsole: false })
})

it('hands the credentials of a finished scan to the panel once and keeps the session ready', async () => {
  const { started, connect } = fakeConnect()
  const service = new QqBindService({ connect, renderQr })
  service.start('qq')
  started[0]!.callbacks.onSuccess([{ appId: '1024', appSecret: 's3cret' }])
  expect(service.status('qq')).toEqual({ state: 'ready', appId: '1024', appSecret: 's3cret' })
  // The secret is delivered only once, so the panel's later polls cannot leak it again.
  expect(service.status('qq')).toEqual({ state: 'ready' })
})

it('reports an expired QR code and a failed scan as their own states', () => {
  const { started, connect } = fakeConnect()
  const service = new QqBindService({ connect, renderQr })
  service.start('qq')
  started[0]!.callbacks.onQrExpired?.()
  expect(service.status('qq')).toEqual({ state: 'expired' })
  started[0]!.callbacks.onFailure(new Error('the scan was rejected'))
  expect(service.status('qq')).toEqual({ state: 'failed', error: 'the scan was rejected' })
})

it('ignores the callbacks of a session that a newer start replaced', () => {
  const { started, connect } = fakeConnect()
  const service = new QqBindService({ connect, renderQr })
  service.start('qq')
  service.start('qq')
  expect(started[0]!.stopped).toBe(1)
  started[0]!.callbacks.onSuccess([{ appId: 'old', appSecret: 'stale' }])
  expect(service.status('qq')).toEqual({ state: 'pending' })
  started[1]!.callbacks.onSuccess([{ appId: 'new', appSecret: 'fresh' }])
  expect(service.status('qq')).toEqual({ state: 'ready', appId: 'new', appSecret: 'fresh' })
})

it('drops a cancelled session back to idle and stops the connector', () => {
  const { started, connect } = fakeConnect()
  const service = new QqBindService({ connect, renderQr })
  service.start('qq')
  started[0]!.callbacks.onSuccess([{ appId: '1024', appSecret: 's3cret' }])
  service.cancel('qq')
  expect(started[0]!.stopped).toBe(1)
  expect(service.status('qq')).toEqual({ state: 'idle' })
  // Callbacks that arrive after the cancel cannot revive the session the panel stopped watching.
  started[0]!.callbacks.onQrDisplayed?.('https://q.qq.com/connect?token=late')
  expect(service.status('qq')).toEqual({ state: 'idle' })
  service.dispose()
  expect(service.status('qq')).toEqual({ state: 'idle' })
})

it('keeps the scanned URL usable when the host cannot render the QR image', async () => {
  const { started, connect } = fakeConnect()
  const renderBroken: QrRenderFn = () => Promise.reject(new Error('no encoder'))
  const service = new QqBindService({ connect, renderQr: renderBroken })
  service.start('qq')
  started[0]!.callbacks.onQrDisplayed?.('https://q.qq.com/connect?token=t1')
  await vi.waitFor(() => expect(service.status('qq').url).toBe('https://q.qq.com/connect?token=t1'))
  expect(service.status('qq')).toEqual({ state: 'pending', url: 'https://q.qq.com/connect?token=t1' })
})

it('renders a scanned URL as an SVG data URL in the host', async () => {
  const dataUrl = await renderQrDataUrl('https://q.qq.com/connect?token=t1')
  expect(dataUrl).toMatch(/^data:image\/svg\+xml;base64,/)
  expect(Buffer.from(dataUrl.slice('data:image/svg+xml;base64,'.length), 'base64').toString('utf8')).toMatch(/^<svg/)
})

type Handler = (req: unknown, res: unknown) => Promise<void>
/** Mounts the management routes on a fake web server over a Source registry of the given instances. */
function serve(sources: { id: string; kind: string }[]) {
  let handler: Handler = async () => {}
  const ctx = { webServer: { host: '127.0.0.1', port: 3082, register: (route: { handler: Handler }) => { handler = route.handler
    return () => {} } } }
  const dispose = registerHttp(ctx as never, { ready: Promise.resolve(), sources: { instances: () => sources } } as unknown as HttpHost)
  const call = async (method: string, path: string) => {
    let status = 0, text = ''
    const headers = { host: '127.0.0.1:3082', 'x-orchestrator-request': '1' }
    const req = { method, url: `/orchestrator/api/${path}`, headers, async *[Symbol.asyncIterator]() { /* no body */ } }
    await handler(req, { writeHead: (code: number) => { status = code }, end: (data: string) => { text = data } })
    return { status, body: JSON.parse(text) as Record<string, unknown> }
  }
  return { call, dispose }
}

it('serves the three binding routes of a QQ Source and refuses Sources of another kind', async () => {
  const { call, dispose } = serve([{ id: 'qq', kind: 'qq' }, { id: 'feishu', kind: 'feishu' }])
  // Reading and cancelling never reach the connector, so they run without a scan.
  expect(await call('GET', 'sources/qq/bind')).toEqual({ status: 200, body: { state: 'idle' } })
  expect(await call('DELETE', 'sources/qq/bind')).toEqual({ status: 200, body: { cancelled: true } })
  expect(await call('GET', 'sources/feishu/bind')).toMatchObject({ status: 400 })
  expect(await call('DELETE', 'sources/feishu/bind')).toMatchObject({ status: 400 })
  expect(await call('GET', 'sources/nope/bind')).toEqual({ status: 404, body: { error: 'Source not found' } })
  dispose()
})
