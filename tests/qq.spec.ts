/** QQ Source: configuration schema, trigger mapping, thread aggregation, policy/scope, reply chunking, and the gate's refusal. */
import { describe, expect, it } from 'vitest'
import { threadKey, type Thread, type Trigger } from '../src/core/index.ts'
import { SettingsSchema, settingsPolicy } from '../src/policy.ts'
import type { SourceContext } from '../src/sources/host.ts'
import { QqConfigSchema, qqKind, SOURCE } from '../src/sources/qq.ts'
import { qqTrigger, sendQqReply, setQqSession, type QqInbound } from '../src/sources/qq-live.ts'
import { qqDirectThread, qqGroupThread, qqImageKeys, qqThreadKey, qqTriggerId, splitQqText } from '../src/sources/qq-shared.ts'
import { SourceRegistry } from '../src/sources/registry.ts'
import { testDeployment } from './fixtures/deployment.ts'

const AT = '2026-11-26T08:00:00Z'
const CONFIG = QqConfigSchema.parse({})

const c2c = (overrides: Partial<QqInbound> = {}): QqInbound => ({
  kind: 'c2c', messageId: 'msg-1', timestamp: AT, content: '修复这个 bug', author: { id: 'user-1' }, ...overrides,
})
const group = (overrides: Partial<QqInbound> = {}): QqInbound => ({
  kind: 'group', messageId: 'gmsg-1', timestamp: AT, content: '看看这个', author: { id: 'member-1' },
  groupOpenid: 'group-1', mentions: [{ is_you: true, member_openid: 'member-1' }], ...overrides,
})
const triggerOf = (message: QqInbound): Trigger => {
  const trigger = qqTrigger(message)
  if (!trigger) throw new Error('expected a Trigger')
  return trigger
}
const thread = (id: string): Thread => ({
  key: qqThreadKey(id), ref: { source: SOURCE, id }, createdAt: AT, subscriptions: [], correlated: [], pending: [], meta: {},
})

describe('QQ configuration', () => {
  it('fills the documented defaults and rejects an unknown field', () => {
    expect(CONFIG).toEqual({ appId: '', appSecret: '', directMessages: true, groups: true, markdown: false, maxChars: 1_500, replyWindowMs: 0 })
    expect(() => QqConfigSchema.parse({ appId: 'app-1', appSecret: 's', unknown: true })).toThrow()
    expect(() => QqConfigSchema.parse({ maxChars: 10 })).toThrow()
    expect(QqConfigSchema.parse({ appSecret: 'secret-value' }).appSecret).toBe('secret-value')
  })

  it('declares one panel field per setting and the qq health entry', () => {
    expect(qqKind.fields.map(field => field.key)).toEqual(['appId', 'appSecret', 'directMessages', 'groups', 'markdown', 'maxChars', 'replyWindowMs'])
    expect(qqKind.health).toEqual(['qq'])
    expect(qqKind.kind).toBe('qq')
    // The secret is never echoed in a label or hint.
    expect(JSON.stringify(qqKind.fields)).not.toContain('secret-value')
  })
})

describe('QQ trigger mapping', () => {
  it('maps a direct message to the qq:<messageId> Trigger with a direct channel address', () => {
    const trigger = triggerOf(c2c())
    expect(trigger).toMatchObject({
      id: 'qq:msg-1', source: 'qq', human: true, addressed: 'direct', at: '2026-11-26T08:00:00.000Z', text: '修复这个 bug',
      actor: { source: 'qq', id: 'user-1' },
      threads: [{ source: 'qq', id: 'direct:user-1' }],
      channel: {
        source: 'qq', thread: 'qq:direct:user-1',
        address: { transport: 'live', kind: 'c2c', userId: 'user-1', groupOpenid: '', targetId: 'user-1', msgId: 'msg-1' },
      },
      meta: { kind: 'c2c', msgId: 'msg-1', userId: 'user-1' },
    })
    expect(qqTriggerId('msg-1')).toBe('qq:msg-1')
  })

  it('maps a group mention to the group thread and strips the @ placeholder', () => {
    const trigger = triggerOf(group({ content: '<@!bot-openid>\u200b 看看这个' }))
    expect(trigger).toMatchObject({
      id: 'qq:gmsg-1', addressed: 'mention', text: '看看这个',
      threads: [{ source: 'qq', id: 'group:group-1' }],
      channel: { thread: 'qq:group:group-1', address: { kind: 'group', userId: '', groupOpenid: 'group-1', targetId: 'group-1' } },
      meta: { kind: 'group', groupOpenid: 'group-1' },
    })
  })

  it('marks a group message that does not mention the bot as unaddressed, and never marks a bot human', () => {
    expect(triggerOf(group({ mentions: [] })).addressed).toBeUndefined()
    expect(triggerOf(group({ rawEventType: 'GROUP_MESSAGE_CREATE', mentions: [] })).addressed).toBeUndefined()
    expect(triggerOf(group({ rawEventType: 'GROUP_AT_MESSAGE_CREATE', mentions: undefined })).addressed).toBe('mention')
    const machine = triggerOf(group({ author: { id: 'other-bot', isBot: true } }))
    expect(machine.human).toBe(false)
    expect(machine.meta.bot).toBe(true)
  })

  it('keeps one Trigger id for the same message, so a replayed event is deduplicated', () => {
    expect(triggerOf(c2c()).id).toBe(triggerOf(c2c()).id)
    expect(new Set([triggerOf(c2c()).id, triggerOf(c2c({ content: 'again' })).id]).size).toBe(1)
  })

  it('aggregates every message of one conversation onto its own thread', () => {
    const first = triggerOf(c2c({ messageId: 'msg-1' }))
    const second = triggerOf(c2c({ messageId: 'msg-2', content: '继续' }))
    const other = triggerOf(c2c({ messageId: 'msg-3', author: { id: 'user-2' } }))
    const one = triggerOf(group({ messageId: 'gmsg-1' }))
    const two = triggerOf(group({ messageId: 'gmsg-2', author: { id: 'member-2', name: '王五' } }))
    expect(first.threads[0]!.id).toBe(second.threads[0]!.id)
    expect(threadKey(first.threads[0]!)).toBe('qq:direct:user-1')
    expect(threadKey(second.threads[0]!)).toBe('qq:direct:user-1')
    expect(first.channel?.thread).toBe('qq:direct:user-1')
    expect(other.threads[0]!.id).toBe(qqDirectThread('user-2'))
    expect(one.threads[0]!.id).toBe(qqGroupThread('group-1'))
    expect(two.threads[0]!.id).toBe(one.threads[0]!.id)
    expect(triggerOf(group({ messageId: 'gmsg-3', groupOpenid: 'group-2' })).channel?.thread).toBe('qq:group:group-2')
  })

  it('refuses a message this Source does not read', () => {
    expect(qqTrigger(c2c({ kind: 'guild' }))).toBeUndefined()
    expect(qqTrigger(c2c({ kind: 'dm' }))).toBeUndefined()
    expect(qqTrigger(group({ groupOpenid: undefined }))).toBeUndefined()
    expect(qqTrigger(c2c({ content: '   ' }))).toBeUndefined()
    expect(qqTrigger(c2c({ messageId: '' }))).toBeUndefined()
    expect(qqTrigger(c2c({ author: { id: '' } }))).toBeUndefined()
  })

  it('turns attachments into numbered markers and keeps a voice transcription', () => {
    const trigger = triggerOf(c2c({ content: '看附件', attachments: [
      { content_type: 'image/png', url: 'https://example.invalid/a', filename: 'shot.png' },
      { content_type: 'voice/silk', url: 'https://example.invalid/v', asr_refer_text: '看附件' },
      { content_type: 'file', url: 'https://example.invalid/f', filename: 'report.pdf' },
    ] }))
    expect(trigger.text).toBe('看附件\n[图片] img_qq_0\n[语音] 看附件\n[文件] file_qq_0')
    expect(trigger.meta.media).toEqual([
      { key: 'img_qq_0', marker: '[图片] img_qq_0', kind: 'image', url: 'https://example.invalid/a', name: 'shot.png' },
      { key: 'file_qq_0', marker: '[文件] file_qq_0', kind: 'file', url: 'https://example.invalid/f', name: 'report.pdf' },
    ])
    expect(qqImageKeys(trigger.text)).toEqual(['img_qq_0'])
    expect(triggerOf(c2c({ content: '', attachments: [{ content_type: 'voice/silk' }] })).text)
      .toBe('[语音消息，QQ 未提供转写文本]')
  })
})

describe('QQ policy, scope and channel', () => {
  it('listens to group @ and configurable direct messages with matching admission rows', () => {
    expect(qqKind.scope?.({ meta: { kind: 'group' } }, CONFIG)).toEqual({ listened: true, observed: false, row: 'group' })
    expect(qqKind.scope?.({ meta: { kind: 'c2c' } }, CONFIG)).toEqual({ listened: true, observed: false, row: 'direct' })
    expect(qqKind.scope?.({ meta: { kind: 'group' } }, QqConfigSchema.parse({ groups: false })))
      .toEqual({ listened: false, reason: 'qq_groups_off' })
    expect(qqKind.scope?.({ meta: { kind: 'c2c' } }, QqConfigSchema.parse({ directMessages: false })))
      .toEqual({ listened: false, reason: 'qq_direct_messages_off' })
    expect(qqKind.scope?.({ meta: { kind: 'guild' } }, CONFIG)).toEqual({ listened: false, reason: 'qq_unsupported_chat' })

    const rows = qqKind.policy?.rows?.(CONFIG) ?? []
    expect(rows.map(row => row.id)).toEqual(['group', 'direct'])
    for (const row of rows) {
      expect(row.cells).toEqual({ listedUnaddressed: false, unlistedAddressed: true, unlistedUnaddressed: false })
    }
    expect(qqKind.policy?.explicit.zh).toContain('@')
    expect(qqKind.channel?.allowed?.({ kind: 'c2c' }, QqConfigSchema.parse({ directMessages: false }))).toBe(false)
    expect(qqKind.channel?.allowed?.({ kind: 'group' }, QqConfigSchema.parse({ directMessages: false }))).toBe(true)
    expect(qqKind.channel?.link({ msgId: 'msg-1' }, {})).toEqual({
      url: '', label: { zh: 'QQ 消息', en: 'QQ message' }, triggerId: 'qq:msg-1',
    })
  })

  it('exposes the QQ environment variables only for QQ tickets', () => {
    const values = qqKind.environment?.values({ deployment: testDeployment(), config: CONFIG, trigger: triggerOf(group()) })
    expect(values).toEqual({ DSH_SUPERAGENT_QQ_CHAT: 'group-1', DSH_SUPERAGENT_QQ_ACCOUNT: 'member-1' })
    expect(qqKind.environment?.values({ deployment: testDeployment(), config: CONFIG, trigger: triggerOf(c2c()) }))
      .toEqual({ DSH_SUPERAGENT_QQ_CHAT: 'user-1', DSH_SUPERAGENT_QQ_ACCOUNT: 'user-1' })
    expect(qqKind.environment?.values({ deployment: testDeployment(), config: CONFIG }))
      .toEqual({ DSH_SUPERAGENT_QQ_CHAT: '', DSH_SUPERAGENT_QQ_ACCOUNT: '' })
  })

  it('returns the triggering message as thread context and reads its image keys', async () => {
    const trigger = triggerOf(c2c({ content: '[图片] img_qq_0' }))
    const context = qqKind.threadContext
    expect(context?.messageId(trigger)).toBe('msg-1')
    await expect(context?.read({} as never, trigger, 'thread', undefined, CONFIG)).resolves.toEqual({
      messages: [{ id: 'msg-1', from: 'user-1', at: '2026-11-26T08:00:00.000Z', text: '[图片] img_qq_0' }],
      body: { messages: [{ id: 'msg-1', from: 'user-1', at: '2026-11-26T08:00:00.000Z', text: '[图片] img_qq_0' }] },
    })
    await expect(context?.read({} as never, trigger, 'thread', 'next', CONFIG)).resolves.toEqual({ messages: [], body: { messages: [] } })
    expect(context?.images?.('[图片] img_qq_0 和 img_qq_1')).toEqual(['img_qq_0', 'img_qq_1'])
  })
})

describe('QQ reply chunking', () => {
  it('splits a long reply into messages that each fit the limit', () => {
    const text = `${'第一段。'.repeat(40)}\n\n${'y'.repeat(2_500)}`
    const chunks = splitQqText(text, 500)
    expect(chunks.length).toBeGreaterThan(3)
    for (const chunk of chunks) expect(chunk.length).toBeLessThanOrEqual(500)
    expect(chunks.join('').replace(/\n/g, '')).toBe(text.replace(/\n/g, ''))
  })

  it('keeps short text whole, packs paragraphs and cuts an unbroken run', () => {
    expect(splitQqText('收到', 100)).toEqual(['收到'])
    expect(splitQqText('a\n\nb', 100)).toEqual(['a\n\nb'])
    expect(splitQqText('a\n\nb', 3)).toEqual(['a', 'b'])
    expect(splitQqText('x'.repeat(25), 10)).toEqual(['x'.repeat(10), 'x'.repeat(10), 'x'.repeat(5)])
    expect(splitQqText('   ', 10)).toEqual([])
  })
})

/** Builds the Policy the Engine would build for `allowed`, with this Source kind registered. */
function policyFor(allowed: { id: string; name?: string }[]) {
  const settings = SettingsSchema.parse({ policy: { sources: { qq: { allowed } } } })
  const registry = new SourceRegistry(() => settings)
  registry.register(qqKind)
  return settingsPolicy(settings, registry)
}

describe('QQ authorization', () => {
  it('refuses an emptied allowlist: the same direct message grants nothing', () => {
    const trigger = triggerOf(c2c())
    // Reverse evidence: with `allowed` empty the gate does not admit the message, so no Ticket can start from it.
    expect(policyFor([]).gate(trigger, thread('direct:user-1'), [])).toEqual({ admissible: false, reason: 'not_a_member' })
    expect(policyFor([{ id: 'someone-else' }]).gate(trigger, thread('direct:user-1'), [])).toEqual({ admissible: false, reason: 'not_a_member' })
    // Positive control: the same message and thread with its sender listed is an explicit request.
    expect(policyFor([{ id: 'user-1' }]).gate(trigger, thread('direct:user-1'), [])).toMatchObject({
      admissible: true, strength: 'explicit', basis: { via: 'addressed', addressed: 'direct', sender: 'user-1' },
    })
  })

  it('refuses a group message that does not mention the bot, and a bot message that addresses it', () => {
    const unaddressed = triggerOf(group({ mentions: [] }))
    expect(policyFor([{ id: 'member-1' }]).gate(unaddressed, thread('group:group-1'), []))
      .toEqual({ admissible: false, reason: 'no_mention' })
    expect(policyFor([{ id: 'member-1' }]).gate(triggerOf(group()), thread('group:group-1'), []))
      .toMatchObject({ admissible: true, strength: 'explicit', basis: { via: 'addressed', addressed: 'mention' } })
    // A bot is not on the human allowlist, so its message can never authorize work on its own.
    const machine = triggerOf(group({ author: { id: 'other-bot', isBot: true } }))
    expect(policyFor([{ id: 'other-bot' }]).gate(machine, thread('group:group-1'), []))
      .toEqual({ admissible: false, reason: 'not_human' })
  })

  it('stops listening when the receiving chat is switched off', () => {
    const settings = SettingsSchema.parse({ sources: { qq: { enabled: true, config: { directMessages: false } } } })
    const registry = new SourceRegistry(() => settings)
    registry.register(qqKind)
    expect(registry.scope({ source: 'qq', meta: { kind: 'c2c' } })).toEqual({ listened: false, reason: 'qq_direct_messages_off' })
    expect(registry.scope({ source: 'qq', meta: { kind: 'group' } })).toEqual({ listened: true, observed: false, row: 'group' })
  })
})

describe('QQ channel without a connection', () => {
  it('refuses to send and drops a reply with no target', async () => {
    setQqSession(undefined)
    const message = {
      id: 'out-1', kind: 'reply' as const, text: '收到',
      channel: { source: SOURCE, thread: 'qq:direct:user-1', address: { transport: 'live', kind: 'c2c', userId: 'user-1', targetId: 'user-1', msgId: 'msg-1' } },
    }
    await expect(sendQqReply(message)).rejects.toThrow('not ready')
    const context: Pick<SourceContext, 'commands'> = { commands: {} as never }
    await expect(qqKind.channel?.send?.(context, message)).rejects.toThrow('not ready')
  })
})
