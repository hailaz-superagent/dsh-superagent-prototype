/** QQ chat commands: parsing, the allowlist gate, the `/status`, `/stop` and `/retry` branches over a fake context, and the runner interception. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { OutboundMessage, Ticket, Trigger } from '../src/core/index.ts'
import type { SourceContext } from '../src/sources/host.ts'
import type { QqConfig } from '../src/sources/qq.ts'
import { QqConfigSchema } from '../src/sources/qq.ts'
import { qqTrigger, setQqSession, startQq, type QqBot, type QqInbound } from '../src/sources/qq-live.ts'
import {
  PAIRING, QQ_NOT_ALLOWED, QQ_NO_RETRY, QQ_NO_STOP, QQ_NO_TICKETS, formatQqTime, handleQqControl, parseQqCommand,
  shortQqTicketId, ticketStatus, type QqPairing,
} from '../src/sources/qq-pair.ts'

const AT = '2026-11-26T08:00:00Z'
const THREAD = 'qq:direct:user-1'

const c2c = (text: string, overrides: Partial<QqInbound> = {}): QqInbound => ({
  kind: 'c2c', messageId: 'msg-1', timestamp: AT, content: text, author: { id: 'user-1', name: '张三' }, ...overrides,
})

const triggerOf = (text: string, overrides: Partial<QqInbound> = {}): Trigger => {
  const trigger = qqTrigger(c2c(text, overrides))
  if (!trigger) throw new Error('expected a Trigger')
  return trigger
}

interface TicketFields {
  title?: string
  thread?: string
  assignment?: { state: 'pending' | 'running' | 'ended'; report?: string }
  updatedAt?: string
  ended?: boolean
}

const ticket = (id: string, fields: TicketFields = {}): Ticket => {
  const assignment = fields.assignment ?? { state: 'running' as const }
  return {
    id,
    title: fields.title ?? `工单 ${id}`,
    decisionId: '',
    mandate: { strength: 'explicit', policyVersion: '', basis: { via: 'listed' }, actor: { source: 'qq', id: 'user-1' }, scope: '' },
    channels: [{ source: 'qq', thread: fields.thread ?? THREAD, address: {} }],
    assignments: [{
      id: `${id}-0`, state: assignment.state, createdAt: AT,
      ...assignment.report ? { report: { state: assignment.report as never, summary: '', at: AT } } : {},
    }],
    inputs: [],
    undelivered: [],
    createdAt: AT,
    updatedAt: fields.updatedAt ?? AT,
    origin: { triggerId: '', triggerIds: [] },
    ...fields.ended ? { ended: { at: AT, by: 'human' as const, outcome: 'stopped' as const } } : {},
  }
}

interface FakeOptions {
  allowed?: { id: string; name?: string }[]
  open?: Ticket[]
  byId?: Record<string, Ticket>
  subscriptions?: string[]
  retryable?: string[]
  pairing?: QqPairing
  config?: QqConfig
}

const CONFIG = QqConfigSchema.parse({ appId: 'app-1', appSecret: 'secret-1' })

function fakeContext(options: FakeOptions = {}) {
  const notified: OutboundMessage[] = []
  const stopped: { id: string; reason?: string }[] = []
  const retried: string[] = []
  const received: Trigger[] = []
  const retryable = new Set(options.retryable ?? [])
  const state = new Map<string, unknown>()
  const enrolled: { id: string; name?: string }[] = []
  if (options.pairing) state.set(PAIRING, options.pairing)
  const context = {
    config: () => options.config ?? CONFIG,
    receive: (trigger: Trigger) => { received.push(trigger); return {} as never },
    state: {
      get: (key: string): unknown => state.get(key),
      set: (key: string, value: unknown): void => { state.set(key, value) },
      keys: () => [],
    },
    policy: {
      allowed: () => options.allowed ?? [],
      enroll: async (_kind: string, entry: { id: string; name?: string }) => { enrolled.push(entry) },
    },
    tickets: {
      get: (id: string) => options.byId?.[id],
      open: () => options.open ?? [],
      stop: (id: string, reason?: string) => { stopped.push({ id, ...reason ? { reason } : {} }) },
      retry: (id: string) => {
        if (!retryable.has(id)) throw new Error('notRetryable')
        retried.push(id)
      },
      bindThread: () => {},
      threadClosed: () => {},
    },
    threads: {
      get: (key: string) => options.subscriptions === undefined ? undefined : {
        key, ref: { source: 'qq', id: key }, createdAt: AT, subscriptions: options.subscriptions, correlated: [], pending: [], meta: {},
      },
      subscribed: () => [],
      describe: () => {},
      patch: () => {},
    },
    notify: (message: OutboundMessage) => { notified.push(message) },
    report: () => {},
  }
  return { ctx: context as unknown as SourceContext, notified, stopped, retried, received, enrolled, state }
}

describe('QQ command parsing', () => {
  it('reads the three commands, ignoring case, a full-width slash and arguments', () => {
    expect(parseQqCommand('/status')).toBe('status')
    expect(parseQqCommand('/STATUS')).toBe('status')
    expect(parseQqCommand('／status')).toBe('status')
    expect(parseQqCommand(' /Stop ')).toBe('stop')
    expect(parseQqCommand('／RETRY')).toBe('retry')
    expect(parseQqCommand('/retry 现在')).toBe('retry')
    expect(parseQqCommand('/status\n')).toBe('status')
  })

  it('reads no command from anything else', () => {
    expect(parseQqCommand('status')).toBeUndefined()
    expect(parseQqCommand('/stat')).toBeUndefined()
    expect(parseQqCommand('/statuses')).toBeUndefined()
    expect(parseQqCommand('/stop!')).toBeUndefined()
    expect(parseQqCommand('/status 和 /stop')).toBe('status')
    expect(parseQqCommand('请执行 /status')).toBeUndefined()
    expect(parseQqCommand('修复这个 bug')).toBeUndefined()
  })
})

describe('QQ command authorization', () => {
  it('refuses every command from a sender who is not on the allowlist', async () => {
    const { ctx, notified, stopped, retried } = fakeContext({ allowed: [{ id: 'someone-else' }] })
    for (const text of ['/status', '/stop', '/retry']) {
      await expect(handleQqControl(ctx, triggerOf(text))).resolves.toBe(true)
    }
    expect(notified.map(message => message.text)).toEqual([QQ_NOT_ALLOWED, QQ_NOT_ALLOWED, QQ_NOT_ALLOWED])
    expect(stopped).toEqual([])
    expect(retried).toEqual([])
    // The answer is a reply to the message that asked, under its deterministic id.
    expect(notified[0]).toEqual({ id: 'qq-cmd:msg-1', channel: triggerOf('/status').channel, text: QQ_NOT_ALLOWED, kind: 'reply' })
  })
})

describe('QQ /status', () => {
  it('lists the open tickets of this conversation with their short id, title, state and update time', async () => {
    const running = ticket('aaaaaaaa-1111', { title: '修复登录', assignment: { state: 'running', report: 'progress' } })
    const waiting = ticket('bbbbbbbb-2222', { title: '补充测试', assignment: { state: 'running', report: 'waiting' } })
    const ended = ticket('cccccccc-3333', { title: '已经结束', ended: true })
    const otherThread = ticket('dddddddd-4444', { title: '别的会话', thread: 'qq:group:group-1' })
    const { ctx, notified } = fakeContext({
      allowed: [{ id: 'user-1' }],
      open: [running, waiting, ended, otherThread],
      byId: { [running.id]: running, [waiting.id]: waiting, [ended.id]: ended, [otherThread.id]: otherThread },
      subscriptions: [running.id],
    })
    await expect(handleQqControl(ctx, triggerOf('/status'))).resolves.toBe(true)
    const text = notified[0]!.text
    expect(text).toContain('进行中的工单 2 个')
    expect(text).toContain(`• ${shortQqTicketId(running.id)} 修复登录 · 进行中 · 更新 ${formatQqTime(AT)}`)
    expect(text).toContain(`• ${shortQqTicketId(waiting.id)} 补充测试 · 等待回复 · 更新 ${formatQqTime(AT)}`)
    // An ended ticket is not "in progress", and another conversation's ticket is not this thread's.
    expect(text).not.toContain(shortQqTicketId(ended.id))
    expect(text).not.toContain(shortQqTicketId(otherThread.id))
  })

  it('finds a ticket by its channel thread as well as by the thread subscription, newest first', async () => {
    const older = ticket('aaaaaaaa-1111', { title: '旧工单', updatedAt: '2026-11-26T08:00:00.000Z' })
    const newer = ticket('bbbbbbbb-2222', { title: '新工单', updatedAt: '2026-11-27T09:30:00.000Z' })
    const { ctx, notified } = fakeContext({
      allowed: [{ id: 'user-1' }],
      open: [older, newer],
      byId: { [older.id]: older, [newer.id]: newer },
    })
    await handleQqControl(ctx, triggerOf('/status'))
    const text = notified[0]!.text
    expect(text.indexOf(shortQqTicketId(newer.id))).toBeLessThan(text.indexOf(shortQqTicketId(older.id)))
  })

  it('says there is no ticket in progress when this conversation has none', async () => {
    const { ctx, notified } = fakeContext({ allowed: [{ id: 'user-1' }] })
    await expect(handleQqControl(ctx, triggerOf('/status'))).resolves.toBe(true)
    expect(notified).toEqual([{ id: 'qq-cmd:msg-1', channel: triggerOf('/status').channel, text: QQ_NO_TICKETS, kind: 'reply' }])
  })
})

describe('QQ /stop', () => {
  it('stops every open ticket of this conversation with the QQ reason and answers with their short ids', async () => {
    const first = ticket('aaaaaaaa-1111', { updatedAt: '2026-11-27T09:30:00.000Z' })
    const second = ticket('bbbbbbbb-2222', { updatedAt: '2026-11-26T08:00:00.000Z' })
    const ended = ticket('cccccccc-3333', { ended: true })
    const other = ticket('dddddddd-4444', { thread: 'qq:group:group-1' })
    const { ctx, notified, stopped } = fakeContext({
      allowed: [{ id: 'user-1' }],
      open: [first, second, ended, other],
      byId: { [first.id]: first, [second.id]: second, [ended.id]: ended, [other.id]: other },
      subscriptions: [first.id],
    })
    await expect(handleQqControl(ctx, triggerOf('/stop'))).resolves.toBe(true)
    expect(stopped).toEqual([
      { id: first.id, reason: 'stopped from QQ' },
      { id: second.id, reason: 'stopped from QQ' },
    ])
    expect(notified[0]!.text).toBe(`已停止 ${shortQqTicketId(first.id)}、${shortQqTicketId(second.id)}`)
  })

  it('says there is nothing to stop when this conversation has no open ticket', async () => {
    const { ctx, notified, stopped } = fakeContext({ allowed: [{ id: 'user-1' }] })
    await expect(handleQqControl(ctx, triggerOf('/stop'))).resolves.toBe(true)
    expect(stopped).toEqual([])
    expect(notified[0]).toMatchObject({ text: QQ_NO_STOP, kind: 'reply' })
  })
})

describe('QQ /retry', () => {
  it('retries the newest ticket of this conversation that the engine accepts', async () => {
    const newest = ticket('aaaaaaaa-1111', { updatedAt: '2026-11-27T09:30:00.000Z' })
    const older = ticket('bbbbbbbb-2222', { updatedAt: '2026-11-26T08:00:00.000Z' })
    const { ctx, notified, retried } = fakeContext({
      allowed: [{ id: 'user-1' }],
      open: [older, newest],
      byId: { [newest.id]: newest, [older.id]: older },
      retryable: [newest.id, older.id],
    })
    await expect(handleQqControl(ctx, triggerOf('/retry'))).resolves.toBe(true)
    expect(retried).toEqual([newest.id])
    expect(notified[0]).toMatchObject({ id: 'qq-cmd:msg-1', text: `已重试 ${shortQqTicketId(newest.id)}`, kind: 'reply' })
  })

  it('skips a ticket the engine refuses to retry and offers the next one', async () => {
    const stopped = ticket('aaaaaaaa-1111', { updatedAt: '2026-11-27T09:30:00.000Z', ended: true })
    const failed = ticket('bbbbbbbb-2222', { updatedAt: '2026-11-26T08:00:00.000Z', assignment: { state: 'running', report: 'failed' } })
    const { ctx, notified, retried } = fakeContext({
      allowed: [{ id: 'user-1' }],
      open: [],
      byId: { [stopped.id]: stopped, [failed.id]: failed },
      subscriptions: [stopped.id, failed.id],
      retryable: [failed.id],
    })
    await expect(handleQqControl(ctx, triggerOf('/retry'))).resolves.toBe(true)
    expect(retried).toEqual([failed.id])
    expect(notified[0]!.text).toBe(`已重试 ${shortQqTicketId(failed.id)}`)
  })

  it('says there is nothing to retry when every ticket of this conversation refuses', async () => {
    const stopped = ticket('aaaaaaaa-1111', { ended: true })
    const { ctx, notified, retried } = fakeContext({
      allowed: [{ id: 'user-1' }],
      byId: { [stopped.id]: stopped },
      subscriptions: [stopped.id],
    })
    await expect(handleQqControl(ctx, triggerOf('/retry'))).resolves.toBe(true)
    expect(retried).toEqual([])
    expect(notified[0]).toMatchObject({ text: QQ_NO_RETRY, kind: 'reply' })
  })
})

describe('QQ ticket status line', () => {
  it('reads the latest assignment and its report', () => {
    expect(ticketStatus(ticket('a', { assignment: { state: 'pending' } }))).toBe('排队中')
    expect(ticketStatus(ticket('b', { assignment: { state: 'running', report: 'progress' } }))).toBe('进行中')
    expect(ticketStatus(ticket('c', { assignment: { state: 'running', report: 'waiting' } }))).toBe('等待回复')
    expect(ticketStatus(ticket('d', { assignment: { state: 'running', report: 'blocked' } }))).toBe('受阻')
    expect(ticketStatus(ticket('e', { assignment: { state: 'running', report: 'failed' } }))).toBe('失败')
    expect(ticketStatus(ticket('f', { assignment: { state: 'ended' } }))).toBe('已结束')
    expect(ticketStatus({ ...ticket('g'), assignments: [] })).toBe('待认领')
    expect(ticketStatus(ticket('h', { assignment: { state: 'running' } }))).toBe('进行中')
  })

  it('formats an update time as MM-DD HH:mm in the deployment clock', () => {
    const local = new Date(2026, 11, 10, 4, 5, 6)
    expect(formatQqTime(local.toISOString())).toBe('12-10 04:05')
    expect(formatQqTime('not a time')).toBe('not a time')
  })
})

describe('QQ runner interception', () => {
  afterEach(() => { setQqSession(undefined) })

  const bot = () => {
    let onMessage: ((message: QqInbound) => void) | undefined
    return {
      connectionState: 'idle' as const,
      onMessage(handler: (message: QqInbound) => void) { onMessage = handler },
      onConnection: () => {},
      onError: () => {},
      connect: () => {},
      disconnect: () => {},
      async sendText() {},
      message(message: QqInbound) { onMessage?.(message) },
    } satisfies QqBot & { message(message: QqInbound): void }
  }

  it('answers a pairing code from the runner and never ingests it as a Trigger', async () => {
    const qq = bot()
    const { ctx, notified, received, enrolled, state } = fakeContext({
      config: CONFIG,
      pairing: {
        code: 'ABCD2345', createdAt: new Date(Date.now() - 60_000).toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString(),
      },
    })
    const run = startQq(ctx, CONFIG, new AbortController().signal, () => qq)
    qq.message(c2c('ABCD-2345'))
    await vi.waitFor(() => expect(notified).toHaveLength(1), { timeout: 5_000 })
    expect(notified[0]).toMatchObject({ id: 'qq-cmd:msg-1', kind: 'reply' })
    expect(enrolled).toEqual([{ id: 'user-1', name: '张三' }])
    expect((state.get(PAIRING) as QqPairing).usedAt).toBeTruthy()
    expect(received).toEqual([])
    await run.stop()
  })

  it('answers a command from the runner, and still ingests an ordinary message', async () => {
    const qq = bot()
    const { ctx, notified, received } = fakeContext({ config: CONFIG, allowed: [{ id: 'user-1' }] })
    const run = startQq(ctx, CONFIG, new AbortController().signal, () => qq)
    qq.message(c2c('/status'))
    await vi.waitFor(() => expect(notified).toHaveLength(1), { timeout: 5_000 })
    expect(notified[0]).toMatchObject({ id: 'qq-cmd:msg-1', text: QQ_NO_TICKETS, kind: 'reply' })
    qq.message(c2c('修复这个 bug', { messageId: 'msg-2' }))
    await vi.waitFor(() => expect(received).toHaveLength(1), { timeout: 5_000 })
    expect(received[0]!.id).toBe('qq:msg-2')
    await run.stop()
  })
})
