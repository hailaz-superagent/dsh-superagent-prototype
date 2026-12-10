/** Pairing code of the QQ Source: its three management routes, their kind guard, and the KV entry the bot shares. */
import { expect, it } from 'vitest'
import { QqPairService } from '../src/app/qq-pair.ts'
import { registerHttp, type HttpHost } from '../src/app/http.ts'
import { PAIRING, PAIRING_TTL_MS, checkPairing, type QqPairing } from '../src/sources/qq-pair.ts'

/** In-memory stand-in for the three Store methods a pairing code uses, keyed the way the Store keys records. */
function memoryStore() {
  const entries = new Map<string, unknown>()
  return {
    entries,
    get: <V>(key: string): V | undefined => entries.get(key) as V | undefined,
    set: <V>(key: string, value: V): void => { entries.set(key, value) },
    delete: (key: string): void => { entries.delete(key) },
  }
}
type Handler = (req: unknown, res: unknown) => Promise<void>
/** Mounts the management routes on a fake web server over a Source registry of the given instances. */
function serve(sources: { id: string; kind: string }[]) {
  const store = memoryStore()
  let handler: Handler = async () => {}
  const ctx = { webServer: { host: '127.0.0.1', port: 3082, register: (route: { handler: Handler }) => { handler = route.handler
    return () => {} } } }
  const dispose = registerHttp(ctx as never, { ready: Promise.resolve(), store, sources: { instances: () => sources } } as unknown as HttpHost)
  const call = async (method: string, path: string) => {
    let status = 0, text = ''
    const headers = { host: '127.0.0.1:3082', 'x-orchestrator-request': '1' }
    const req = { method, url: `/orchestrator/api/${path}`, headers, async *[Symbol.asyncIterator]() { /* no body */ } }
    await handler(req, { writeHead: (code: number) => { status = code }, end: (data: string) => { text = data } })
    return { status, body: JSON.parse(text) as Record<string, unknown> }
  }
  return { call, dispose, store }
}

it('issues a code that the panel can read back, and cancels it', async () => {
  const { call, dispose } = serve([{ id: 'qq', kind: 'qq' }])
  const issued = await call('POST', 'sources/qq/pair')
  expect(issued.status).toBe(200)
  expect(issued.body.code).toMatch(/^[A-Z0-9]{8}$/)
  expect(await call('GET', 'sources/qq/pair')).toEqual({ status: 200, body: { code: issued.body.code, expiresAt: issued.body.expiresAt } })
  expect(await call('DELETE', 'sources/qq/pair')).toEqual({ status: 200, body: { cancelled: true } })
  // With the entry gone the panel shows no code, and the bot has nothing to match the old one against.
  expect(await call('GET', 'sources/qq/pair')).toEqual({ status: 200, body: {} })
  dispose()
})

it('keeps a code for ten minutes in the KV entry the bot reads', async () => {
  const { call, dispose, store } = serve([{ id: 'qq', kind: 'qq' }])
  const before = Date.now()
  const { body } = await call('POST', 'sources/qq/pair')
  const expiresAt = body.expiresAt as string
  expect(expiresAt).toMatch(/^\d{4}-\d{2}-\d{2}T/)
  expect(Date.parse(expiresAt) - before).toBeGreaterThanOrEqual(PAIRING_TTL_MS - 1000)
  expect(Date.parse(expiresAt) - before).toBeLessThanOrEqual(PAIRING_TTL_MS + 1000)
  // The bot and the panel share this one record: the code is stored as issued, without the panel's grouping dash.
  expect(store.entries.get(PAIRING)).toMatchObject({ code: body.code, expiresAt })
  dispose()
})

it('issues a record the QQ bot reads as the pairing code, grouped or not, and a new POST retires it', async () => {
  const { call, dispose, store } = serve([{ id: 'qq', kind: 'qq' }])
  const first = await call('POST', 'sources/qq/pair')
  const code = first.body.code as string
  const pairing = store.entries.get(PAIRING) as QqPairing | undefined
  expect(checkPairing(pairing, code)).toBe('match')
  // A person sends the code as the panel shows it, so the display hyphen must not stop the bot from matching.
  expect(checkPairing(pairing, `${code.slice(0, 4)}-${code.slice(4)}`)).toBe('match')
  const second = await call('POST', 'sources/qq/pair')
  expect(checkPairing(store.entries.get(PAIRING) as QqPairing, code)).toBe('none')
  expect(checkPairing(store.entries.get(PAIRING) as QqPairing, second.body.code as string)).toBe('match')
  dispose()
})

it('replaces the previous code on every POST, so only the newest one stays valid', async () => {
  const { call, dispose, store } = serve([{ id: 'qq', kind: 'qq' }])
  const first = await call('POST', 'sources/qq/pair')
  const second = await call('POST', 'sources/qq/pair')
  expect(second.body.code).not.toBe(first.body.code)
  // A single record is all the bot reads, and it now holds the newer code, so the older one matches nothing.
  expect(store.entries.size).toBe(1)
  expect(store.entries.get(PAIRING)).toMatchObject({ code: second.body.code, expiresAt: second.body.expiresAt })
  expect(await call('GET', 'sources/qq/pair')).toEqual({ status: 200, body: { code: second.body.code, expiresAt: second.body.expiresAt } })
  dispose()
})

it('reports a code the bot already used', async () => {
  const { call, dispose, store } = serve([{ id: 'qq', kind: 'qq' }])
  const { body } = await call('POST', 'sources/qq/pair')
  const usedAt = new Date().toISOString()
  store.set(PAIRING, { code: body.code, createdAt: new Date().toISOString(), expiresAt: body.expiresAt, usedAt })
  expect(await call('GET', 'sources/qq/pair')).toEqual({ status: 200, body: { code: body.code, expiresAt: body.expiresAt, usedAt } })
  dispose()
})

it('serves pairing routes only for a QQ Source: other kinds are client errors and an unknown Source is missing', async () => {
  const { call, dispose } = serve([{ id: 'qq', kind: 'qq' }, { id: 'feishu', kind: 'feishu' }])
  for (const method of ['POST', 'GET', 'DELETE']) {
    expect(await call(method, 'sources/feishu/pair')).toMatchObject({ status: 400 })
    expect(await call(method, 'sources/nope/pair')).toEqual({ status: 404, body: { error: 'Source not found' } })
  }
  dispose()
})

it('generates codes with the Source module itself, keeping the clock and the alphabet under test control', () => {
  const store = memoryStore()
  const now = new Date('2026-12-10T04:00:00.000Z')
  const service = new QqPairService(store, { now: () => now, random: () => 0 })
  expect(service.issue()).toEqual({ code: 'AAAAAAAA', expiresAt: '2026-12-10T04:10:00.000Z' })
  expect(store.entries.get(PAIRING)).toEqual({ code: 'AAAAAAAA', createdAt: '2026-12-10T04:00:00.000Z',
    expiresAt: '2026-12-10T04:10:00.000Z' })
  expect(service.status()).toEqual({ code: 'AAAAAAAA', expiresAt: '2026-12-10T04:10:00.000Z' })
  service.cancel()
  expect(service.status()).toEqual({})
})
