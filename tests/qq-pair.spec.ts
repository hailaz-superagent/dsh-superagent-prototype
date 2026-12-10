/** QQ pairing codes: format, TTL, tolerance, single use, KV persistence, and the enrollment path in front of `ctx.receive`. */
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Store } from '../src/app/store.ts'
import type { OutboundMessage, Ticket, Trigger } from '../src/core/index.ts'
import type { Health, SourceContext } from '../src/sources/host.ts'
import { qqTrigger, type QqInbound } from '../src/sources/qq-live.ts'
import {
  PAIRING, PAIRING_CODE_LENGTH, PAIRING_TTL_MS, QQ_CODE_SPENT, QQ_ENROLLED, QQ_ENROLL_FAILED, checkPairing, formatPairingCode,
  generatePairingCode, handleQqControl, newPairing, parsePairingCode, spendPairing, type QqPairing,
} from '../src/sources/qq-pair.ts'

const AT = '2026-11-26T08:00:00Z'
const NOW = Date.parse('2026-12-10T12:00:00Z')
const directory = (): string => mkdtempSync(join(tmpdir(), 'qq-pair-'))

const c2c = (text: string, overrides: Partial<QqInbound> = {}): QqInbound => ({
  kind: 'c2c', messageId: 'msg-1', timestamp: AT, content: text, author: { id: 'user-1', name: '张三' }, ...overrides,
})

const triggerOf = (text: string, overrides: Partial<QqInbound> = {}): Trigger => {
  const trigger = qqTrigger(c2c(text, overrides))
  if (!trigger) throw new Error('expected a Trigger')
  return trigger
}

/** A stored code for `code`, valid at `NOW` unless `overrides` says otherwise. */
const pairing = (code = 'ABCD2345', overrides: Partial<QqPairing> = {}): QqPairing => ({
  code,
  createdAt: new Date(NOW - 60_000).toISOString(),
  expiresAt: new Date(NOW + PAIRING_TTL_MS).toISOString(),
  ...overrides,
})

interface FakeOptions {
  pairing?: QqPairing
  allowed?: { id: string; name?: string }[]
  enrollFails?: boolean
}

function fakeContext(options: FakeOptions = {}) {
  const state = new Map<string, unknown>()
  if (options.pairing) state.set(PAIRING, options.pairing)
  const notified: OutboundMessage[] = []
  const enrolled: { id: string; name?: string }[] = []
  const reports: Health[] = []
  const context = {
    state: {
      get: <V>(key: string): V | undefined => state.get(key) as V | undefined,
      set: <V>(key: string, value: V | undefined): void => { state.set(key, value) },
      keys: (): string[] => [],
    },
    policy: {
      allowed: () => options.allowed ?? [],
      enroll: async (_kind: string, entry: { id: string; name?: string }): Promise<void> => {
        if (options.enrollFails) throw new Error('policy save conflict')
        enrolled.push(entry)
      },
    },
    tickets: { get: () => undefined, open: (): Ticket[] => [], stop: () => {}, retry: () => {}, bindThread: () => {}, threadClosed: () => {} },
    threads: { get: () => undefined, subscribed: () => [], describe: () => {}, patch: () => {} },
    notify: (message: OutboundMessage): void => { notified.push(message) },
    report: (_entry: string, value: Health): void => { reports.push(value) },
  }
  return { ctx: context as unknown as SourceContext, notified, enrolled, reports, state }
}

describe('pairing code generation', () => {
  it('generates eight uppercase letters or digits and displays them as XXXX-XXXX', () => {
    for (let round = 0; round < 20; round += 1) {
      const code = generatePairingCode()
      expect(code).toHaveLength(PAIRING_CODE_LENGTH)
      expect(code).toMatch(/^[A-Z0-9]{8}$/)
      expect(formatPairingCode(code)).toMatch(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/)
      expect(formatPairingCode(code).replace('-', '')).toBe(code)
    }
    // A deterministic random source pins the alphabet: the first and last letters of it.
    expect(generatePairingCode(() => 0)).toBe('AAAAAAAA')
    expect(generatePairingCode(bound => bound - 1)).toBe('99999999')
  })

  it('stamps a ten-minute lifetime and no use', () => {
    const fresh = newPairing(new Date(NOW), () => 3)
    expect(fresh.usedAt).toBeUndefined()
    expect(Date.parse(fresh.expiresAt) - Date.parse(fresh.createdAt)).toBe(PAIRING_TTL_MS)
    expect(Date.parse(fresh.createdAt)).toBe(NOW)
    expect(formatPairingCode(fresh.code)).toBe(`${fresh.code.slice(0, 4)}-${fresh.code.slice(4)}`)
  })
})

describe('pairing code parsing', () => {
  it('accepts the hyphen, spaces and lowercase, and normalizes to the stored form', () => {
    expect(parsePairingCode('ABCD-2345')).toBe('ABCD2345')
    expect(parsePairingCode('abcd2345')).toBe('ABCD2345')
    expect(parsePairingCode('  ABCD 2345  ')).toBe('ABCD2345')
    expect(parsePairingCode('ABCD－2345')).toBe('ABCD2345')
    expect(parsePairingCode('ABCD-2345\n')).toBe('ABCD2345')
  })

  it('refuses text that is not code-shaped, so an ordinary message never enrolls anyone', () => {
    expect(parsePairingCode('ABCD-234')).toBeUndefined()
    expect(parsePairingCode('ABCD-23456')).toBeUndefined()
    expect(parsePairingCode('帮我看下 ABCD2345')).toBeUndefined()
    expect(parsePairingCode('修复这个 bug')).toBeUndefined()
    expect(parsePairingCode('/status')).toBeUndefined()
    expect(parsePairingCode('')).toBeUndefined()
  })
})

describe('pairing code checks', () => {
  it('classifies a message against the stored code', () => {
    expect(checkPairing(undefined, 'ABCD-2345', NOW)).toBe('none')
    expect(checkPairing(pairing(), 'ABCD-2345', NOW)).toBe('match')
    expect(checkPairing(pairing(), 'abcd2345', NOW)).toBe('match')
    expect(checkPairing(pairing(), 'ZZZZ2345', NOW)).toBe('none')
    expect(checkPairing(pairing(), '随便说点别的', NOW)).toBe('none')
    // The same code inside a sentence is an ordinary message.
    expect(checkPairing(pairing(), '配对码 ABCD-2345', NOW)).toBe('none')
  })

  it('expires ten minutes after it was generated, at the boundary too', () => {
    const expired = pairing('ABCD2345', { expiresAt: new Date(NOW - 1).toISOString() })
    expect(checkPairing(expired, 'ABCD-2345', NOW)).toBe('expired')
    expect(checkPairing(pairing('ABCD2345', { expiresAt: new Date(NOW).toISOString() }), 'ABCD-2345', NOW)).toBe('expired')
    expect(checkPairing(pairing('ABCD2345', { expiresAt: new Date(NOW + 1).toISOString() }), 'ABCD-2345', NOW)).toBe('match')
  })

  it('stays spent after it enrolled someone', () => {
    const spent = spendPairing(pairing(), new Date(NOW))
    expect(spent.usedAt).toBe(new Date(NOW).toISOString())
    expect(spent.code).toBe('ABCD2345')
    expect(checkPairing(spent, 'ABCD-2345', NOW)).toBe('used')
    // `spendPairing` is pure: the record it was given is unchanged.
    expect(pairing().usedAt).toBeUndefined()
  })
})

describe('pairing code KV persistence', () => {
  it('round-trips the record through the state database, as a restart would read it', () => {
    const path = join(directory(), 'orchestrator.sqlite')
    const first = new Store(path)
    const stored = newPairing(new Date(NOW), () => 7)
    first.set(PAIRING, stored)
    first.close()

    const reopened = new Store(path)
    expect(reopened.get(PAIRING)).toEqual(stored)
    reopened.set(PAIRING, spendPairing(stored, new Date(NOW)))
    expect(reopened.get(PAIRING)).toMatchObject({ code: stored.code, usedAt: new Date(NOW).toISOString() })
    reopened.close()
  })
})

describe('pairing code enrollment', () => {
  beforeEach(() => { vi.useFakeTimers({ now: NOW }) })
  afterEach(() => { vi.useRealTimers() })

  it('enrolls the sender once, answers once, marks the code spent and creates no Trigger', async () => {
    const { ctx, notified, enrolled, state } = fakeContext({ pairing: pairing() })
    await expect(handleQqControl(ctx, triggerOf('ABCD-2345'))).resolves.toBe(true)
    expect(enrolled).toEqual([{ id: 'user-1', name: '张三' }])
    expect(notified).toEqual([{
      id: 'qq-cmd:msg-1',
      channel: triggerOf('ABCD-2345').channel,
      text: QQ_ENROLLED,
      kind: 'reply',
    }])
    expect((state.get(PAIRING) as QqPairing).usedAt).toBeTruthy()

    // Sending the same code again answers that it is spent, and does not enroll the sender twice.
    await expect(handleQqControl(ctx, triggerOf('ABCD-2345'))).resolves.toBe(true)
    expect(enrolled).toHaveLength(1)
    expect(notified.at(-1)).toMatchObject({ text: QQ_CODE_SPENT, kind: 'reply' })
  })

  it('refuses an expired code without enrolling anyone', async () => {
    const expired = pairing('ABCD2345', { expiresAt: new Date(NOW - 1).toISOString() })
    const { ctx, notified, enrolled } = fakeContext({ pairing: expired })
    await expect(handleQqControl(ctx, triggerOf('ABCD-2345'))).resolves.toBe(true)
    expect(enrolled).toEqual([])
    expect(notified.at(-1)).toMatchObject({ text: QQ_CODE_SPENT, kind: 'reply' })
  })

  it('leaves a message that is not the code to the ordinary Trigger path', async () => {
    const { ctx, notified, enrolled } = fakeContext({ pairing: pairing() })
    await expect(handleQqControl(ctx, triggerOf('修复登录问题'))).resolves.toBe(false)
    await expect(handleQqControl(ctx, triggerOf('ABCD-9999'))).resolves.toBe(false)
    expect(enrolled).toEqual([])
    expect(notified).toEqual([])
  })

  it('never enrolls a bot, which is not a person', async () => {
    const { ctx, notified, enrolled } = fakeContext({ pairing: pairing() })
    await expect(handleQqControl(ctx, triggerOf('ABCD-2345', { author: { id: 'other-bot', isBot: true } }))).resolves.toBe(false)
    expect(enrolled).toEqual([])
    expect(notified).toEqual([])
  })

  it('reports a failed enrollment, keeps the code usable and says so', async () => {
    const { ctx, notified, enrolled, reports, state } = fakeContext({ pairing: pairing(), enrollFails: true })
    await expect(handleQqControl(ctx, triggerOf('ABCD-2345'))).resolves.toBe(true)
    expect(enrolled).toEqual([])
    expect(notified.at(-1)).toMatchObject({ text: QQ_ENROLL_FAILED, kind: 'reply' })
    expect(reports.at(-1)).toMatchObject({ state: 'error' })
    expect((state.get(PAIRING) as QqPairing).usedAt).toBeUndefined()
  })
})
