/** QQ long connection: Trigger ingest, health mapping, replies, media, and the real SDK adapter over a fake gateway. */
import { createServer, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { WebSocketServer, type WebSocket } from 'ws'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Health } from '../src/sources/host.ts'
import type { OutboundMessage, Trigger } from '../src/core/index.ts'
import { QqConfigSchema, SOURCE, type QqConfig } from '../src/sources/qq.ts'
import {
  observeQqMessage, prepareQqMedia, qqHealth, readQqImage, sdkQqBot, sendQqReply, setQqSession, startQq,
  type QqBot, type QqConnectionState, type QqInbound, type QqMediaFetcher, type QqOutboundMedia, type QqReplyTarget,
} from '../src/sources/qq-live.ts'
import { qqDirectThread, qqTriggerId } from '../src/sources/qq-shared.ts'
import { testDeployment } from './fixtures/deployment.ts'

const AT = '2026-11-26T08:00:00Z'
const CONFIG = QqConfigSchema.parse({ appId: 'app-1', appSecret: 'secret-1' })
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d])

const servers: WebSocketServer[] = []
const httpServers: ReturnType<typeof createServer>[] = []
afterEach(async () => {
  vi.unstubAllGlobals()
  setQqSession(undefined)
  await Promise.all(httpServers.splice(0).map(server => new Promise<void>(resolve => { server.close(() => resolve()) })))
  await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => {
    for (const client of server.clients) client.terminate()
    server.close(() => resolve())
  })))
})

const c2c = (overrides: Partial<QqInbound> = {}): QqInbound => ({
  kind: 'c2c', messageId: 'msg-1', timestamp: AT, content: '修复这个 bug', author: { id: 'user-1' }, ...overrides,
})

interface FakeBot extends QqBot {
  readonly sent: { target: QqReplyTarget; text: string }[]
  readonly media: { target: QqReplyTarget; media: QqOutboundMedia }[]
  readonly state: { connected: QqConnectionState; connects: number; disconnects: number; failure?: Error }
  connection(next: QqConnectionState): void
  failed(error: unknown): void
  message(message: QqInbound): void
}

function fakeBot(): FakeBot {
  let onMessage: ((message: QqInbound) => void) | undefined
  let onConnection: ((state: QqConnectionState) => void) | undefined
  let onError: ((error: unknown) => void) | undefined
  const sent: { target: QqReplyTarget; text: string }[] = []
  const media: { target: QqReplyTarget; media: QqOutboundMedia }[] = []
  const state: { connected: QqConnectionState; connects: number; disconnects: number; failure?: Error } = {
    connected: 'idle', connects: 0, disconnects: 0,
  }
  return {
    get connectionState() { return state.connected },
    sent, media, state,
    onMessage(handler) { onMessage = handler },
    onConnection(handler) { onConnection = handler },
    onError(handler) { onError = handler },
    connect() { state.connects += 1; state.connected = 'connecting' },
    disconnect() { state.disconnects += 1; state.connected = 'idle' },
    async sendText(target, text) {
      if (state.failure) throw state.failure
      sent.push({ target, text })
    },
    async sendMedia(target, item) { media.push({ target, media: item }) },
    connection(next) { state.connected = next; onConnection?.(next) },
    failed(error) { onError?.(error) },
    message(message) { onMessage?.(message) },
  }
}

function context(config: QqConfig, stateDir = '/tmp/dsh-superagent-test') {
  const received: Trigger[] = []
  const reports: Health[] = []
  const ctx = {
    deployment: testDeployment({ stateDir }),
    commands: {},
    ready: Promise.resolve(),
    configured: () => true,
    config: (id: string) => id === SOURCE ? config : undefined,
    receive: async (trigger: Trigger) => { received.push(trigger); return {} as never },
    atomic: <T>(work: () => T): T => work(),
    state: { get: () => undefined, set: () => {}, keys: () => [] },
    threads: { get: () => undefined, subscribed: () => [], describe: () => {}, patch: () => {} },
    tickets: { get: () => undefined, open: () => [], bindThread: () => {}, threadClosed: () => {} },
    triggers: { get: () => undefined, latest: () => undefined },
    notify: () => {},
    report: (_entry: string, value: Health) => { reports.push(value) },
  }
  return { ctx: ctx as never, received, reports }
}

const outbound = (overrides: Partial<OutboundMessage> = {}): OutboundMessage => ({
  id: 'out-1', kind: 'reply', text: '收到，正在处理',
  channel: {
    source: SOURCE,
    thread: 'qq:direct:user-1',
    address: { transport: 'live', kind: 'c2c', userId: 'user-1', groupOpenid: '', targetId: 'user-1', msgId: 'msg-1' },
  },
  ...overrides,
})

const triggerOf = (message: QqInbound): Trigger => {
  const seen = message
  return {
    id: qqTriggerId(seen.messageId), source: SOURCE, threads: [{ source: SOURCE, id: qqDirectThread('user-1') }],
    actor: { source: SOURCE, id: 'user-1' }, human: true, addressed: 'direct', at: new Date(AT).toISOString(),
    text: seen.content,
    meta: {
      msgId: seen.messageId,
      ...seen.attachments ? {
        media: seen.attachments.map((item, index) => item.content_type?.startsWith('image/')
          ? { key: `img_qq_${index}`, marker: `[图片] img_qq_${index}`, kind: 'image', url: item.url ?? '' }
          : { key: `file_qq_${index}`, marker: `[文件] file_qq_${index}`, kind: 'file', url: item.url ?? '', name: item.filename }),
      } : {},
    },
  } as Trigger
}

describe('QQ connection health', () => {
  it('maps every connection state to a Source health entry', () => {
    expect(qqHealth('connected')).toMatchObject({ state: 'ready' })
    expect(qqHealth('connecting')).toMatchObject({ state: 'starting' })
    expect(qqHealth('resuming')).toMatchObject({ state: 'starting' })
    expect(qqHealth('idle')).toMatchObject({ state: 'starting' })
    expect(qqHealth('disconnected')).toMatchObject({ state: 'error' })
    expect(qqHealth('disconnected').detail).toContain('closed')
  })
})

describe('QQ runner', () => {
  it('connects, reports each state, ingests a message once, and disconnects on stop', async () => {
    const bot = fakeBot()
    const { ctx, received, reports } = context(CONFIG)
    const run = startQq(ctx, CONFIG, new AbortController().signal, () => bot)
    expect(bot.state.connects).toBe(1)
    expect(reports.at(-1)).toMatchObject({ state: 'starting' })
    bot.connection('connected')
    expect(reports.at(-1)).toMatchObject({ state: 'ready' })
    bot.connection('resuming')
    expect(reports.at(-1)).toMatchObject({ state: 'starting' })
    bot.connection('disconnected')
    expect(reports.at(-1)).toMatchObject({ state: 'error' })

    bot.message(c2c())
    bot.message(c2c())
    await vi.waitFor(() => expect(received).toHaveLength(1), { timeout: 5_000 })
    expect(received[0]).toMatchObject({ text: '修复这个 bug', addressed: 'direct' })
    // The contract names the Trigger after the message, not after a hash of it.
    expect(received[0]!.id).toBe('qq:msg-1')
    expect(received[0]!.threads).toEqual([{ source: SOURCE, id: qqDirectThread('user-1') }])

    await run.stop()
    expect(bot.state.disconnects).toBe(1)
    bot.message(c2c({ messageId: 'msg-late' }))
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(received).toHaveLength(1)
  })

  it('pauses without credentials and reports an SDK error', () => {
    const bot = fakeBot()
    const { ctx, reports } = context(QqConfigSchema.parse({}))
    startQq(ctx, QqConfigSchema.parse({}), new AbortController().signal, () => bot)
    expect(bot.state.connects).toBe(0)
    expect(reports.at(-1)).toMatchObject({ state: 'paused' })

    const second = fakeBot()
    const failed = context(CONFIG)
    startQq(failed.ctx, CONFIG, new AbortController().signal, () => second)
    second.failed(new Error('socket closed'))
    expect(second.state.connects).toBe(1)
    expect(failed.reports.at(-1)).toMatchObject({ state: 'error' })
  })

  it('keeps a received image on disk before the Trigger is queued', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'qq-live-media-'))
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(PNG, {
      status: 200, headers: { 'content-type': 'image/png', 'content-length': String(PNG.length) },
    })))
    const bot = fakeBot()
    const { ctx, received } = context(CONFIG, directory)
    const run = startQq(ctx, CONFIG, new AbortController().signal, () => bot)
    bot.message(c2c({ content: '', attachments: [{ content_type: 'image/png', url: 'https://example.invalid/i' }] }))
    await vi.waitFor(() => expect(received).toHaveLength(1), { timeout: 5_000 })
    const trigger = received[0]!
    expect(trigger.text).toBe('[图片] img_qq_0')
    const images = trigger.meta.images as { key: string; file: string; mediaType: string; size: number }[]
    expect(images[0]).toMatchObject({ key: 'img_qq_0', mediaType: 'image/png', size: PNG.length })
    expect(await readFile(images[0]!.file)).toEqual(PNG)
    await run.stop()
  })
})

describe('QQ inbound media', () => {
  const fetcher = (data: Buffer): QqMediaFetcher => ({ download: async () => ({ buffer: data, filename: 'photo.png' }) })

  it('downloads an image and a file, and marks a failed download', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'qq-media-'))
    const { ctx } = context(CONFIG, directory)
    const trigger = triggerOf(c2c({ content: '', attachments: [
      { content_type: 'image/png', url: 'https://example.invalid/a' },
      { content_type: 'file', url: 'https://example.invalid/f', filename: 'report.pdf' },
    ] }))
    trigger.text = '看附件\n[图片] img_qq_0\n[文件] file_qq_1'
    await prepareQqMedia(ctx as never, trigger, new AbortController().signal, fetcher(PNG))
    expect(trigger.text).toMatch(/^看附件\n\[图片\] img_qq_0\n\[文件\] report\.pdf（已保存：.*file_qq_1\.png）$/)
    expect((trigger.meta.images as { key: string }[])[0]?.key).toBe('img_qq_0')
    expect(trigger.meta.media).toMatchObject([{ key: 'file_qq_1', kind: 'file', name: 'report.pdf' }])

    const failed = { ...trigger, text: '[图片] img_qq_0', meta: { msgId: 'msg-2', media: [
      { key: 'img_qq_0', marker: '[图片] img_qq_0', kind: 'image', url: 'https://example.invalid/x' },
    ] } } as Trigger
    const broken: QqMediaFetcher = { download: async () => { throw new Error('expired') } }
    await prepareQqMedia(ctx as never, failed, new AbortController().signal, broken)
    expect(failed.text).toBe('[图片不可用]')
    expect(failed.meta.images).toBeUndefined()
  })

  it('reads a downloaded image as an attachment and refuses a key it does not know', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'qq-media-'))
    const { ctx } = context(CONFIG, directory)
    const trigger = triggerOf(c2c({ content: '', attachments: [{ content_type: 'image/png', url: 'https://example.invalid/a' }] }))
    trigger.text = '[图片] img_qq_0'
    await prepareQqMedia(ctx as never, trigger, new AbortController().signal, fetcher(PNG))

    const saveImage = vi.fn().mockResolvedValue({ attachmentId: 'image-id', mediaType: 'image/png', bytes: PNG.length, width: 1, height: 1 })
    const agentCtx = new Context()
    agentCtx.reflect.provide('attachments', { saveImage, imageLimits: { maxImageBytes: 1_000, maxMessageImageBytes: 1_000 } })
    agentCtx.reflect.provide('llm', { resolveModelInfo: vi.fn().mockResolvedValue({ inputModalities: ['text', 'image'] }) })
    const agent = {
      ctx: agentCtx, session: { requestHeader: () => ({ config: { provider: 'p', model: 'm' } }) }, options: {},
    } as unknown as Agent
    await expect(readQqImage(agent, directory, trigger, { id: 'msg-1', text: trigger.text }, 'img_qq_0', new AbortController().signal))
      .resolves.toMatchObject({ source_message_id: 'msg-1', image_key: 'img_qq_0' })
    expect(saveImage).toHaveBeenCalledWith({ data: PNG, mediaType: 'image/png', name: 'img_qq_0.png' })
    await expect(readQqImage(agent, directory, trigger, { id: 'msg-1', text: trigger.text }, 'img_qq_9', new AbortController().signal))
      .rejects.toThrow('Choose an image key')
  })
})

describe('QQ replies', () => {
  const session = (bot: QqBot, config = CONFIG) => {
    const reports: Health[] = []
    setQqSession({ bot, config, report: value => { reports.push(value) } })
    return reports
  }

  it('answers a fresh message passively and a late one with an active message', async () => {
    const bot = fakeBot()
    session(bot)
    observeQqMessage('msg-1')
    expect(await sendQqReply(outbound())).toBe('sent')
    expect(bot.sent).toEqual([{ target: { scope: 'c2c', targetId: 'user-1', msgId: 'msg-1' }, text: '收到，正在处理' }])

    // A message this process never saw, such as one handled before a restart, cannot be answered passively.
    const late = outbound({ id: 'out-2', channel: { ...outbound().channel, address: { ...outbound().channel.address, msgId: 'msg-old' } } })
    expect(await sendQqReply(late)).toBe('sent')
    expect(bot.sent[1]).toEqual({ target: { scope: 'c2c', targetId: 'user-1' }, text: '收到，正在处理' })
  })

  it('follows the configured reply window instead of the platform one', async () => {
    const bot = fakeBot()
    session(bot, QqConfigSchema.parse({ appId: 'app-1', appSecret: 's', replyWindowMs: 1_000 }))
    observeQqMessage('msg-1', Date.now() - 5_000)
    expect(await sendQqReply(outbound())).toBe('sent')
    expect(bot.sent[0]!.target.msgId).toBeUndefined()
  })

  it('sends one message per chunk and never the same reply twice', async () => {
    const bot = fakeBot()
    session(bot, QqConfigSchema.parse({ appId: 'app-1', appSecret: 's', maxChars: 200 }))
    const text = `${'第一段。'.repeat(30)}\n\n${'y'.repeat(300)}`
    expect(await sendQqReply(outbound({ text }))).toBe('sent')
    expect(bot.sent.length).toBeGreaterThan(2)
    for (const item of bot.sent) expect(item.text.length).toBeLessThanOrEqual(200)
    expect(bot.sent.map(item => item.text).join('').replace(/\n/g, '')).toBe(text.replace(/\n/g, ''))
    // The outbox retries a delivery it is unsure about; the same message ID is not sent again.
    const delivered = bot.sent.length
    expect(await sendQqReply(outbound({ text }))).toBe('sent')
    expect(bot.sent).toHaveLength(delivered)
  })

  it('uses at most five passive replies and sends the rest actively', async () => {
    const bot = fakeBot()
    session(bot, QqConfigSchema.parse({ appId: 'app-1', appSecret: 's', maxChars: 200 }))
    observeQqMessage('msg-1')
    expect(await sendQqReply(outbound({ text: 'a'.repeat(1_500) }))).toBe('sent')
    expect(bot.sent).toHaveLength(8)
    expect(bot.sent.filter(item => item.target.msgId === 'msg-1')).toHaveLength(5)
    expect(bot.sent.filter(item => item.target.msgId === undefined)).toHaveLength(3)
  })

  it('uploads a local Markdown image and keeps the rest as text', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'qq-reply-media-'))
    const image = join(directory, 'shot.png')
    await writeFile(image, PNG)
    const bot = fakeBot()
    session(bot)
    expect(await sendQqReply(outbound({ text: `处理完成\n![截图](${image})` }))).toBe('sent')
    expect(bot.sent).toEqual([{ target: { scope: 'c2c', targetId: 'user-1' }, text: '处理完成' }])
    expect(bot.media).toHaveLength(1)
    expect(bot.media[0]).toMatchObject({ target: { scope: 'c2c', targetId: 'user-1' }, media: { kind: 'image', name: 'shot.png' } })
  })

  it('reports a refused active message and drops a reply with no target', async () => {
    const bot = fakeBot()
    const reports = session(bot)
    bot.state.failure = new Error('no active-message permission')
    await expect(sendQqReply(outbound({ channel: { ...outbound().channel, address: { ...outbound().channel.address, msgId: 'msg-old' } } })))
      .rejects.toThrow('no active-message permission')
    expect(reports.at(-1)).toMatchObject({ state: 'error' })
    expect(reports.at(-1)?.detail).toContain('active message')

    const nowhere = outbound({
      channel: { source: SOURCE, thread: 'qq:direct:', address: { transport: 'live', kind: 'c2c', userId: '', groupOpenid: '', targetId: '', msgId: 'msg-1' } },
    })
    bot.state.failure = undefined
    expect(await sendQqReply(nowhere)).toBe('gone')
  })

  it('answers a group message to the group openid', async () => {
    const bot = fakeBot()
    session(bot)
    observeQqMessage('gmsg-1')
    const message = outbound({
      id: 'out-g',
      channel: { source: SOURCE, thread: 'qq:group:group-1', address: {
        transport: 'live', kind: 'group', userId: '', groupOpenid: 'group-1', targetId: 'group-1', msgId: 'gmsg-1',
      } },
    })
    expect(await sendQqReply(message)).toBe('sent')
    expect(bot.sent[0]!.target).toEqual({ scope: 'group', targetId: 'group-1', msgId: 'gmsg-1' })
  })
})

/** A QQ Open Platform stand-in: the token endpoint, the gateway URL, and the message API of one bot. */
async function fakeQqApi(options: { rejectToken?: boolean } = {}): Promise<{
  url: string
  posted: { path: string; body: Record<string, unknown> }[]
  push(event: Record<string, unknown>): void
  close(): Promise<void>
}> {
  const gateway = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  servers.push(gateway)
  await new Promise<void>(resolve => gateway.once('listening', resolve))
  const gatewayPort = (gateway.address() as { port: number }).port
  const sockets: WebSocket[] = []
  gateway.on('connection', socket => {
    sockets.push(socket)
    // The gateway greets a new socket with HELLO; the client answers with IDENTIFY, which opens the session.
    socket.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 30_000 } }))
    socket.on('message', data => {
      const frame = JSON.parse(data.toString()) as { op?: number }
      if (frame.op === 2) {
        socket.send(JSON.stringify({ op: 0, s: 1, t: 'READY', d: { session_id: 'session-1', user: { id: 'bot-1' } } }))
      } else if (frame.op === 1) {
        socket.send(JSON.stringify({ op: 11 }))
      }
    })
  })
  const posted: { path: string; body: Record<string, unknown> }[] = []
  const api = createServer((request, response: ServerResponse) => {
    const path = request.url ?? '/'
    if (request.method === 'POST' && path === '/app/getAppAccessToken') {
      if (options.rejectToken) {
        response.writeHead(401, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ message: 'invalid appid or secret' }))
        return
      }
      reply(response, { access_token: 'token-1', expires_in: 7_200 })
      return
    }
    if (request.method === 'GET' && path === '/gateway') {
      reply(response, { url: `ws://127.0.0.1:${gatewayPort}` })
      return
    }
    let raw = ''
    request.on('data', chunk => { raw += String(chunk) })
    request.on('end', () => {
      posted.push({ path, body: raw ? JSON.parse(raw) as Record<string, unknown> : {} })
      reply(response, { id: 'sent-1', timestamp: AT })
    })
  })
  httpServers.push(api)
  await new Promise<void>(resolve => api.listen(0, '127.0.0.1', resolve))
  const port = (api.address() as AddressInfo).port
  return {
    url: `http://127.0.0.1:${port}`,
    posted,
    push(event) { sockets[0]?.send(JSON.stringify(event)) },
    close: () => new Promise(resolve => {
      for (const socket of sockets) socket.terminate()
      gateway.close(() => resolve())
    }),
  }
}

function reply(response: ServerResponse, value: unknown): void {
  response.writeHead(200, { 'content-type': 'application/json' })
  response.end(JSON.stringify(value))
}

describe('QQ SDK adapter', () => {
  it('authenticates over a real WebSocket, ingests a c2c message, and sends one reply', async () => {
    const fake = await fakeQqApi()
    const { ctx, received, reports } = context(CONFIG)
    const controller = new AbortController()
    const run = startQq(ctx, CONFIG, controller.signal,
      () => sdkQqBot({ appId: 'app-1', appSecret: 'secret-1', baseUrl: fake.url, tokenBaseUrl: fake.url }))
    try {
      await vi.waitFor(() => expect(reports.at(-1)).toMatchObject({ state: 'ready' }), { timeout: 10_000 })
      fake.push({
        op: 0, s: 2, id: 'EVENT-1', t: 'C2C_MESSAGE_CREATE',
        d: { id: 'msg-1', content: '修复这个 bug', timestamp: AT, author: { user_openid: 'user-1' } },
      })
      await vi.waitFor(() => expect(received).toHaveLength(1), { timeout: 10_000 })
      expect(received[0]).toMatchObject({ source: SOURCE, addressed: 'direct', text: '修复这个 bug' })
      expect(received[0]!.id).toBe('qq:msg-1')
      expect(received[0]!.threads).toEqual([{ source: SOURCE, id: 'direct:user-1' }])
      expect(received[0]!.channel?.thread).toBe('qq:direct:user-1')

      expect(await sendQqReply(outbound())).toBe('sent')
      await vi.waitFor(() => expect(fake.posted).toHaveLength(1), { timeout: 10_000 })
      expect(fake.posted[0]!.path).toBe('/v2/users/user-1/messages')
      expect(fake.posted[0]!.body).toMatchObject({ content: '收到，正在处理', msg_type: 0, msg_id: 'msg-1' })
      expect(typeof fake.posted[0]!.body.msg_seq).toBe('number')
    } finally {
      await run.stop()
      controller.abort()
      await fake.close()
    }
  })

  it('reports a refused credential as Source health instead of hanging', async () => {
    const fake = await fakeQqApi({ rejectToken: true })
    const config = QqConfigSchema.parse({ appId: 'app-1', appSecret: 'wrong' })
    const { ctx, reports } = context(config)
    const run = startQq(ctx, config, new AbortController().signal,
      () => sdkQqBot({ appId: 'app-1', appSecret: 'wrong', baseUrl: fake.url, tokenBaseUrl: fake.url }))
    try {
      await vi.waitFor(() => expect(reports.some(report => report.state === 'error')).toBe(true), { timeout: 10_000 })
    } finally {
      await run.stop()
      await fake.close()
    }
  })
})
