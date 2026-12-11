/** QQ Markdown outbound: the switch, the send path, the plain-text downgrade, chunking, and the `/md` self-check. */
import { createServer, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { WebSocketServer, type WebSocket } from 'ws'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Health, SourceContext } from '../src/sources/host.ts'
import type { OutboundMessage, Trigger } from '../src/core/index.ts'
import { QqConfigSchema, SOURCE, qqKind, type QqConfig } from '../src/sources/qq.ts'
import {
  observeQqMessage, sameQqConfig, sdkQqBot, sendQqReply, setQqSession, startQq,
  type QqBot, type QqConnectionState, type QqCredentials, type QqInbound, type QqReplyTarget,
} from '../src/sources/qq-live.ts'
import {
  QQ_MD_OFF, QQ_MD_SAMPLE, QQ_NOT_ALLOWED, handleQqControl, parseQqCommand,
} from '../src/sources/qq-pair.ts'

const AT = '2026-11-26T08:00:00Z'
const CONFIG = QqConfigSchema.parse({ appId: 'app-1', appSecret: 'secret-1' })
const MARKDOWN = QqConfigSchema.parse({ appId: 'app-1', appSecret: 'secret-1', markdown: true })

// Resets the module-level session between tests, so one test's bot never answers another's reply.
afterEach(() => { setQqSession(undefined); vi.unstubAllGlobals() })

interface Sent { target: QqReplyTarget; text: string }

interface FakeBot extends QqBot {
  readonly text: Sent[]
  readonly markdown: Sent[]
  /** Makes every later Markdown send fail, as a bot without the platform permission does. */
  denyMarkdown(error?: Error): void
  /** Makes every later plain-text send fail, as an active message the platform refuses. */
  denyText(error?: Error): void
}

function fakeBot(): FakeBot {
  const text: Sent[] = []
  const markdown: Sent[] = []
  let deniedMarkdown: Error | undefined
  let deniedText: Error | undefined
  return {
    connectionState: 'connected' as QqConnectionState,
    text, markdown,
    onMessage() {},
    onConnection() {},
    onError() {},
    connect() {},
    disconnect() {},
    async sendText(target, value) {
      if (deniedText) throw deniedText
      text.push({ target, text: value })
    },
    async sendMarkdown(target, value) {
      if (deniedMarkdown) throw deniedMarkdown
      markdown.push({ target, text: value })
    },
    denyMarkdown(error = new Error('no markdown permission')) { deniedMarkdown = error },
    denyText(error = new Error('no active-message permission')) { deniedText = error },
  }
}

const session = (bot: QqBot, config: QqConfig = CONFIG): Health[] => {
  const reports: Health[] = []
  setQqSession({ bot, config, report: value => { reports.push(value) } })
  return reports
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

describe('QQ Markdown configuration', () => {
  it('defaults to plain text and exposes one switch between the receive switches and maxChars', () => {
    expect(QqConfigSchema.parse({}).markdown).toBe(false)
    expect(MARKDOWN.markdown).toBe(true)
    const keys = qqKind.fields.map(field => field.key)
    expect(keys.indexOf('markdown')).toBe(keys.indexOf('groups') + 1)
    expect(keys.indexOf('markdown')).toBe(keys.indexOf('maxChars') - 1)
    const field = qqKind.fields.find(item => item.key === 'markdown')
    expect(field).toMatchObject({ type: 'switch' })
    // The hint has to warn that the permission is a precondition, in both languages.
    expect(JSON.stringify(field)).toContain('markdown 权限')
    expect(JSON.stringify(field)).toContain('markdown permission')
  })

  it('reconnects when the switch changes, because it is an SDK constructor option', () => {
    expect(sameQqConfig({ appId: 'app-1', appSecret: 'secret-1' }, CONFIG)).toBe(true)
    expect(sameQqConfig({ appId: 'app-1', appSecret: 'secret-1', markdown: true }, MARKDOWN)).toBe(true)
    expect(sameQqConfig({ appId: 'app-1', appSecret: 'secret-1' }, MARKDOWN)).toBe(false)
    expect(sameQqConfig({ appId: 'app-1', appSecret: 'secret-1', markdown: true }, CONFIG)).toBe(false)
  })
})

describe('QQ Markdown replies', () => {
  it('sends plain text when the switch is off, even on a client that could send Markdown', async () => {
    const bot = fakeBot()
    session(bot, CONFIG)
    observeQqMessage('msg-1')
    expect(await sendQqReply(outbound())).toBe('sent')
    expect(bot.text).toEqual([{ target: { scope: 'c2c', targetId: 'user-1', msgId: 'msg-1' }, text: '收到，正在处理' }])
    expect(bot.markdown).toEqual([])
  })

  it('sends Markdown when the switch is on, keeping the passive reply target', async () => {
    const bot = fakeBot()
    session(bot, MARKDOWN)
    observeQqMessage('msg-1')
    expect(await sendQqReply(outbound({ text: '**完成**' }))).toBe('sent')
    expect(bot.markdown).toEqual([{ target: { scope: 'c2c', targetId: 'user-1', msgId: 'msg-1' }, text: '**完成**' }])
    expect(bot.text).toEqual([])
  })

  it('falls back to plain text for the same chunk and reports the refusal when Markdown is denied', async () => {
    const bot = fakeBot()
    const reports = session(bot, MARKDOWN)
    observeQqMessage('msg-1')
    bot.denyMarkdown(new Error('markdown not enabled for this bot'))
    expect(await sendQqReply(outbound({ text: '# 标题\n\n正文' }))).toBe('sent')
    // The reply is not lost: the very same chunk arrives as text, as a passive reply.
    expect(bot.text).toEqual([{ target: { scope: 'c2c', targetId: 'user-1', msgId: 'msg-1' }, text: '# 标题\n\n正文' }])
    expect(bot.markdown).toEqual([])
    const refusal = reports.find(report => report.state === 'error')
    expect(refusal?.detail).toBe('Markdown 被拒，已降级为纯文本：markdown not enabled for this bot')
  })

  it('downgrades every chunk, not only the first, and still counts the passive replies', async () => {
    const bot = fakeBot()
    const reports = session(bot, QqConfigSchema.parse({ appId: 'app-1', appSecret: 's', markdown: true, maxChars: 200 }))
    observeQqMessage('msg-1')
    bot.denyMarkdown()
    expect(await sendQqReply(outbound({ text: 'a'.repeat(1_500) }))).toBe('sent')
    expect(bot.markdown).toEqual([])
    expect(bot.text).toHaveLength(8)
    expect(bot.text.filter(item => item.target.msgId === 'msg-1')).toHaveLength(5)
    expect(reports.filter(report => report.state === 'error')).toHaveLength(8)
  })

  it('still splits a long reply into chunks of the configured size in Markdown mode', async () => {
    const bot = fakeBot()
    session(bot, QqConfigSchema.parse({ appId: 'app-1', appSecret: 's', markdown: true, maxChars: 200 }))
    const text = `${'第一段。'.repeat(30)}\n\n${'y'.repeat(300)}`
    expect(await sendQqReply(outbound({ text }))).toBe('sent')
    expect(bot.text).toEqual([])
    expect(bot.markdown.length).toBeGreaterThan(2)
    for (const item of bot.markdown) expect(item.text.length).toBeLessThanOrEqual(200)
    expect(bot.markdown.map(item => item.text).join('').replace(/\n/g, '')).toBe(text.replace(/\n/g, ''))
  })

  it('keeps reporting a refused active text send, so the outbox still records the failure', async () => {
    const bot = fakeBot()
    const reports = session(bot, MARKDOWN)
    // A bot that can neither send Markdown nor reach the platform for a proactive message.
    bot.denyMarkdown()
    bot.denyText()
    await expect(sendQqReply(outbound({ channel: { ...outbound().channel, address: {
      ...outbound().channel.address, msgId: 'msg-old',
    } } }))).rejects.toThrow('no active-message permission')
    expect(reports.filter(report => report.detail?.includes('Markdown 被拒，已降级为纯文本'))).toHaveLength(1)
    expect(reports.some(report => report.detail?.includes('active message'))).toBe(true)
  })
})

/** A minimal QQ context for the command path: config, notify and the allowlist. */
function commandContext(config: QqConfig, allowed = [{ id: 'user-1' }]) {
  const notified: OutboundMessage[] = []
  const triggers: Trigger[] = []
  const context = {
    config: (kind: string) => kind === SOURCE ? config : undefined,
    receive: (trigger: Trigger) => { triggers.push(trigger); return {} as never },
    state: { get: () => undefined, set: () => {}, keys: () => [] },
    policy: { allowed: () => allowed, enroll: async () => {} },
    tickets: { get: () => undefined, open: () => [], stop: () => {}, retry: () => { throw new Error('notRetryable') } },
    threads: { get: () => undefined, subscribed: () => [] },
    notify: (message: OutboundMessage) => { notified.push(message) },
    report: () => {},
  }
  return { ctx: context as unknown as SourceContext, notified, triggers }
}

/** The Trigger `/md` produces: a direct message from an allowlisted person. */
const mdTrigger = (): Trigger => ({
  id: 'qq:msg-1', source: SOURCE, threads: [{ source: SOURCE, id: 'direct:user-1' }],
  actor: { source: SOURCE, id: 'user-1' }, human: true, addressed: 'direct', at: new Date(AT).toISOString(),
  text: '/md',
  channel: {
    source: SOURCE, thread: 'qq:direct:user-1',
    address: { transport: 'live', kind: 'c2c', userId: 'user-1', groupOpenid: '', targetId: 'user-1', msgId: 'msg-1' },
  },
  meta: { kind: 'c2c', msgId: 'msg-1', userId: 'user-1' },
} as Trigger)

describe('QQ /md', () => {
  it('reads /md as a command, like the other commands', () => {
    expect(parseQqCommand('/md')).toBe('md')
    expect(parseQqCommand('／MD')).toBe('md')
    expect(parseQqCommand('/md 现在')).toBe('md')
    expect(parseQqCommand('/markdown')).toBeUndefined()
    expect(parseQqCommand('md')).toBeUndefined()
  })

  it('says how to turn Markdown on instead of sending a sample while the switch is off', async () => {
    const { ctx, notified, triggers } = commandContext(CONFIG)
    await expect(handleQqControl(ctx, mdTrigger())).resolves.toBe(true)
    expect(notified).toEqual([{ id: 'qq-cmd:msg-1', channel: mdTrigger().channel, text: QQ_MD_OFF, kind: 'reply' }])
    expect(notified[0]!.text).toBe('Markdown 未开启：请在面板打开 QQ Source 的 Markdown 开关（需机器人已开通权限）')
    expect(triggers).toEqual([])
  })

  it('sends the sample when the switch is on, with every construct needed to judge rendering', async () => {
    const { ctx, notified, triggers } = commandContext(MARKDOWN)
    await expect(handleQqControl(ctx, mdTrigger())).resolves.toBe(true)
    expect(notified).toHaveLength(1)
    // The deterministic id keeps a gateway replay from answering twice.
    expect(notified[0]).toMatchObject({ id: 'qq-cmd:msg-1', kind: 'reply', text: QQ_MD_SAMPLE })
    expect(triggers).toEqual([])
    const sample = notified[0]!.text
    expect(sample).toContain('# Markdown 渲染自检')
    expect(sample).toContain('## 二级标题')
    expect(sample).toContain('**加粗**')
    expect(sample).toContain('*斜体*')
    expect(sample).toContain('`pnpm typecheck`')
    expect(sample).toContain('1. 有序列表第一项')
    expect(sample).toContain('- 无序列表项')
    // A real table: header row, separator row, and two body rows.
    const rows = sample.split('\n').filter(line => line.startsWith('|'))
    expect(rows).toHaveLength(4)
    expect(rows[0]).toBe('| 项目 | 期望效果 |')
    expect(rows[1]).toBe('| --- | --- |')
  })

  it('refuses /md from a sender who is not on the allowlist, as it refuses the other commands', async () => {
    const { ctx, notified } = commandContext(MARKDOWN, [{ id: 'someone-else' }])
    await expect(handleQqControl(ctx, mdTrigger())).resolves.toBe(true)
    expect(notified).toHaveLength(1)
    expect(notified[0]!.text).not.toBe(QQ_MD_SAMPLE)
    expect(notified[0]!.text).toBe(QQ_NOT_ALLOWED)
  })
})

/** A QQ Open Platform stand-in: token endpoint, gateway URL, and the message API of one bot. */
async function fakeQqApi(): Promise<{
  url: string
  posted: { path: string; body: Record<string, unknown> }[]
  close(): Promise<void>
}> {
  const servers: WebSocketServer[] = []
  const httpServers: ReturnType<typeof createServer>[] = []
  const gateway = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  servers.push(gateway)
  await new Promise<void>(resolve => gateway.once('listening', resolve))
  const gatewayPort = (gateway.address() as { port: number }).port
  const sockets: WebSocket[] = []
  gateway.on('connection', socket => {
    sockets.push(socket)
    socket.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 30_000 } }))
    socket.on('message', data => {
      const frame = JSON.parse(data.toString()) as { op?: number }
      if (frame.op === 2) socket.send(JSON.stringify({ op: 0, s: 1, t: 'READY', d: { session_id: 'session-1', user: { id: 'bot-1' } } }))
      else if (frame.op === 1) socket.send(JSON.stringify({ op: 11 }))
    })
  })
  const posted: { path: string; body: Record<string, unknown> }[] = []
  const api = createServer((request, response: ServerResponse) => {
    const path = request.url ?? '/'
    const json = (value: unknown): void => {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify(value))
    }
    if (request.method === 'POST' && path === '/app/getAppAccessToken') {
      json({ access_token: 'token-1', expires_in: 7_200 })
      return
    }
    if (request.method === 'GET' && path === '/gateway') {
      json({ url: `ws://127.0.0.1:${gatewayPort}` })
      return
    }
    let raw = ''
    request.on('data', chunk => { raw += String(chunk) })
    request.on('end', () => {
      posted.push({ path, body: raw ? JSON.parse(raw) as Record<string, unknown> : {} })
      json({ id: 'sent-1', timestamp: AT })
    })
  })
  httpServers.push(api)
  await new Promise<void>(resolve => api.listen(0, '127.0.0.1', resolve))
  const port = (api.address() as AddressInfo).port
  return {
    url: `http://127.0.0.1:${port}`,
    posted,
    close: async () => {
      for (const socket of sockets) socket.terminate()
      await new Promise<void>(resolve => gateway.close(() => resolve()))
      await Promise.all(httpServers.map(server => new Promise<void>(resolve => { server.close(() => resolve()) })))
      servers.length = 0
    },
  }
}

/** A bare Source context, enough for `startQq` to run and for a reply to be sent. */
function hostContext(config: QqConfig) {
  const reports: Health[] = []
  const context = {
    deployment: { stateDir: '/tmp/dsh-superagent-test' },
    commands: {},
    ready: Promise.resolve(),
    configured: () => true,
    config: (kind: string) => kind === SOURCE ? config : undefined,
    receive: async () => ({} as never),
    atomic: <T>(work: () => T): T => work(),
    state: { get: () => undefined, set: () => {}, keys: () => [] },
    threads: { get: () => undefined, subscribed: () => [], describe: () => {}, patch: () => {} },
    tickets: { get: () => undefined, open: () => [], bindThread: () => {}, threadClosed: () => {} },
    triggers: { get: () => undefined, latest: () => undefined },
    notify: () => {},
    report: (_entry: string, value: Health) => { reports.push(value) },
  }
  return { ctx: context as never, reports }
}

describe('QQ SDK adapter over a fake platform', () => {
  const credentials = (markdown: boolean, url: string): QqCredentials =>
    ({ appId: 'app-1', appSecret: 'secret-1', markdown, baseUrl: url, tokenBaseUrl: url })

  it('sends msg_type=2 when Markdown is on, and plain text when it is off', async () => {
    const fake = await fakeQqApi()
    const markdownRun = startQq(hostContext(MARKDOWN).ctx, MARKDOWN, new AbortController().signal,
      value => sdkQqBot(credentials(true, fake.url)))
    try {
      await vi.waitFor(() => expect(markdownRun.credentials.markdown).toBe(true), { timeout: 10_000 })
      observeQqMessage('msg-1')
      expect(await sendQqReply(outbound({ text: '**完成**' }))).toBe('sent')
      await vi.waitFor(() => expect(fake.posted).toHaveLength(1), { timeout: 10_000 })
      expect(fake.posted[0]!.body).toMatchObject({ msg_type: 2, markdown: { content: '**完成**' }, msg_id: 'msg-1' })
      expect(fake.posted[0]!.body.content).toBeUndefined()
    } finally {
      await markdownRun.stop()
      await fake.close()
    }
  })

  it('keeps the downgrade plain: a text send on a markdown-capable client is msg_type=0', async () => {
    const fake = await fakeQqApi()
    const bot = sdkQqBot(credentials(true, fake.url))
    // Connect through a run so the token and gateway handshake happen; the bot then sends over HTTP.
    const run = startQq(hostContext(MARKDOWN).ctx, MARKDOWN, new AbortController().signal, () => bot)
    try {
      await vi.waitFor(() => expect(bot.connectionState).toBe('connected'), { timeout: 10_000 })
      await bot.sendText({ scope: 'c2c', targetId: 'user-1', msgId: 'msg-1' }, '# 纯文本降级')
      await vi.waitFor(() => expect(fake.posted).toHaveLength(1), { timeout: 10_000 })
      // The SDK's own sendText would have switched to msg_type=2 here, which is what a downgrade must avoid.
      expect(fake.posted[0]!.body).toMatchObject({ content: '# 纯文本降级', msg_type: 0, msg_id: 'msg-1' })
      expect(fake.posted[0]!.body.markdown).toBeUndefined()
    } finally {
      await run.stop()
      await fake.close()
    }
  })
})
