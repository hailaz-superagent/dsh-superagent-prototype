/** WeCom long connection: Trigger mapping, reply routing, runner lifecycle, and the real SDK adapter. */
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { WebSocketServer, type WebSocket } from 'ws'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Health } from '../src/sources/host.ts'
import type { OutboundMessage, Trigger } from '../src/core/index.ts'
import type { WecomConfig } from '../src/sources/wecom.ts'
import { WecomConfigSchema } from '../src/sources/wecom.ts'
import {
  LIVE_TRANSPORT, liveMessageText, liveMessageParts, liveTrigger, sendLiveReply, setLiveBot, sdkLiveBot, startLive,
  type LiveBot, type LiveFrame,
} from '../src/sources/wecom-live.ts'
import { liveImageType, readLiveWecomImage } from '../src/sources/wecom-live-image.ts'
import { LIVE_TOPIC_TRANSPORT, type TopicContent } from '../src/sources/wecom-live-topic.ts'
import { SOURCE, wecomTriggerId } from '../src/sources/wecom-shared.ts'
import { testDeployment } from './fixtures/deployment.ts'

const NOW = 1_764_220_800 // 2026-11-26T08:00:00Z in seconds
const MESSAGE = {
  msgid: 'msg-1', aibotid: 'bot-1', chatid: 'group-1', chattype: 'group' as const,
  from: { userid: 'alice' }, create_time: NOW, msgtype: 'text', text: { content: '修复这个 bug' },
}
const FRAME: LiveFrame = { headers: { req_id: 'req-1' }, body: MESSAGE }
const CONFIG: WecomConfig = WecomConfigSchema.parse({ mode: 'live', botId: 'bot-1', secret: 'secret-1' })

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d])

const servers: WebSocketServer[] = []
afterEach(async () => {
  vi.unstubAllGlobals()
  setLiveBot(undefined)
  await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => {
    for (const client of server.clients) client.terminate()
    server.close(() => resolve())
  })))
})

interface FakeBot extends LiveBot {
  readonly replies: { requestId: string; body: Record<string, unknown> }[]
  readonly sends: { chatId: string; body: Record<string, unknown> }[]
  readonly downloads: { url: string; aesKey?: string }[]
  readonly uploads: { type: string; filename: string; size: number }[]
  readonly topicSends: { target: { topicId: string; postId: string; parentReplyId?: string }; content: string }[]
  readonly state: { connected: boolean; connects: number; disconnects: number; download: 'ok' | 'fail'; topicContent?: TopicContent }
  authenticated(): void
  disconnected(reason?: string): void
  failed(error: unknown): void
  message(frame: LiveFrame): void
  topic(frame: LiveFrame): void
}

function fakeBot(): FakeBot {
  let onAuthenticated: (() => void) | undefined
  let onDisconnected: ((reason: string) => void) | undefined
  let onError: ((error: unknown) => void) | undefined
  let onMessage: ((frame: LiveFrame) => void) | undefined
  let onTopic: ((frame: LiveFrame) => void) | undefined
  const state: { connected: boolean; connects: number; disconnects: number; download: 'ok' | 'fail'; topicContent?: TopicContent } = {
    connected: false, connects: 0, disconnects: 0, download: 'ok',
  }
  const replies: { requestId: string; body: Record<string, unknown> }[] = []
  const sends: { chatId: string; body: Record<string, unknown> }[] = []
  const downloads: { url: string; aesKey?: string }[] = []
  const uploads: { type: string; filename: string; size: number }[] = []
  const topicSends: { target: { topicId: string; postId: string; parentReplyId?: string }; content: string }[] = []
  return {
    get connected() { return state.connected },
    state, replies, sends, downloads, uploads, topicSends,
    onAuthenticated(handler) { onAuthenticated = handler },
    onDisconnected(handler) { onDisconnected = handler },
    onError(handler) { onError = handler },
    onMessage(handler) { onMessage = handler },
    onTopic(handler) { onTopic = handler },
    connect() { state.connects += 1; state.connected = true },
    disconnect() { state.disconnects += 1; state.connected = false },
    async reply(requestId, body) { replies.push({ requestId, body }) },
    async sendMessage(chatId, body) { sends.push({ chatId, body }) },
    async downloadFile(url, aesKey) {
      downloads.push({ url, ...(aesKey ? { aesKey } : {}) })
      if (state.download === 'fail') throw new Error('download failed')
      return { buffer: PNG, filename: 'photo.png' }
    },
    async uploadMedia(data, type, filename) {
      uploads.push({ type, filename, size: data.length })
      return `media-${uploads.length}`
    },
    async topicPost(_topicId, postId) {
      return state.topicContent ?? { post_id: postId, content: '频道帖子内容', create_time: 1_700_000_000, creator: { userid: 'alice' } }
    },
    async topicReplyContent(_topicId, _postId, replyId) {
      return state.topicContent ?? { reply_id: replyId, content: '频道评论内容', create_time: 1_700_000_100, creator: { userid: 'alice' } }
    },
    async sendTopicReply(target, content) { topicSends.push({ target, content }) },
    authenticated() { onAuthenticated?.() },
    disconnected(reason = 'network') { state.connected = false; onDisconnected?.(reason) },
    failed(error) { onError?.(error) },
    message(frame) { onMessage?.(frame) },
    topic(frame) { onTopic?.(frame) },
  }
}

function context(config: WecomConfig = CONFIG, deployment = testDeployment()): {
  ctx: Parameters<typeof startLive>[0]
  received: Trigger[]
  reports: Health[]
} {
  const received: Trigger[] = []
  const reports: Health[] = []
  const ctx = {
    deployment,
    commands: {},
    ready: Promise.resolve(),
    configured: () => true,
    config: (kind: string) => kind === SOURCE ? config : undefined,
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

const message = (overrides: Record<string, unknown> = {}): OutboundMessage => ({
  id: 'out-1', kind: 'reply', text: '收到，正在处理',
  channel: {
    source: SOURCE,
    thread: 'wecom:group:group-1',
    address: {
      transport: LIVE_TRANSPORT, chatId: 'group-1', userId: 'alice', reqId: 'req-1',
      msgId: 'msg-1', chatType: 'group',
    },
  },
  ...overrides,
})

describe('WeCom long-connection Trigger', () => {
  it('maps a group mention to the chat thread with a live channel address', () => {
    const trigger = liveTrigger(FRAME)!
    expect(trigger).toMatchObject({
      id: wecomTriggerId('msg-1'), source: SOURCE, human: true, addressed: 'mention',
      at: new Date(NOW * 1000).toISOString(), text: '修复这个 bug',
      actor: { source: SOURCE, id: 'alice' },
      threads: [{ source: SOURCE, id: 'group:group-1' }],
      channel: {
        source: SOURCE, thread: 'wecom:group:group-1',
        address: { transport: 'live', chatId: 'group-1', userId: 'alice', reqId: 'req-1', msgId: 'msg-1', chatType: 'group' },
      },
      meta: { chatId: 'group-1', userId: 'alice', reqId: 'req-1', msgId: 'msg-1', chatType: 'group', transport: 'live' },
    })
  })

  it('uses the sender for a direct chat without a chat id', () => {
    const trigger = liveTrigger({ headers: { req_id: 'req-2' }, body: {
      ...MESSAGE, msgid: 'msg-2', chatid: undefined, chattype: 'single', text: { content: '在吗' },
    } })!
    expect(trigger.addressed).toBe('direct')
    expect(trigger.threads).toEqual([{ source: SOURCE, id: 'direct:alice' }])
    expect(trigger.channel?.address).toMatchObject({ chatId: '', userId: 'alice', reqId: 'req-2', chatType: 'single' })
  })

  it('reads mixed text, voice transcription, and strips mention placeholders', () => {
    const mixed = liveTrigger({ headers: { req_id: 'req-3' }, body: {
      ...MESSAGE, msgid: 'msg-3', msgtype: 'mixed',
      mixed: { msg_item: [
        { msgtype: 'text', text: { content: '${inline_mention:ph_1}\u200b第一行' } },
        { msgtype: 'image', image: { url: 'https://example.invalid/a' } },
        { msgtype: 'text', text: { content: '第二行' } },
      ] },
    } })!
    expect(mixed.text).toBe('第一行\n[图片] img_wecom_0\n第二行')
    expect(liveMessageText({
      msgid: 'v', chattype: 'single', from: { userid: 'alice' }, msgtype: 'voice', voice: { content: '语音转写' },
    })).toBe('语音转写')
    expect(liveMessageText({
      msgid: 'v2', chattype: 'single', from: { userid: 'alice' }, msgtype: 'voice', voice: { content: '  ' },
    })).toBe('[语音消息，企业微信未提供转写文本]')
    expect(liveTrigger({ headers: { req_id: 'req-v' }, body: {
      msgid: 'msg-v', chattype: 'single', from: { userid: 'alice' }, msgtype: 'voice',
    } })?.text).toBe('[语音消息，企业微信未提供转写文本]')
    expect(liveMessageText({
      msgid: 'i', chattype: 'single', from: { userid: 'alice' }, msgtype: 'image', image: { url: 'https://example.invalid/i' },
    })).toBe('[图片] img_wecom_0')
    expect(liveTrigger({ headers: { req_id: 'req-4' }, body: {
      ...MESSAGE, msgid: 'msg-i', msgtype: 'image', image: { url: 'https://example.invalid/i', aeskey: 'k' },
    } })?.meta.media).toEqual([{ key: 'img_wecom_0', marker: '[图片] img_wecom_0', kind: 'image', url: 'https://example.invalid/i', aeskey: 'k' }])
    expect(liveMessageText({
      msgid: 'f', chattype: 'single', from: { userid: 'alice' }, msgtype: 'file',
      file: { name: 'report.pdf', url: 'https://example.invalid/f' },
    })).toBe('[文件] file_wecom_0')
    expect(liveMessageText({
      msgid: 'vid', chattype: 'single', from: { userid: 'alice' }, msgtype: 'video',
      video: { name: 'demo.mp4', url: 'https://example.invalid/v' },
    })).toBe('[视频] video_wecom_0')
    const quoted = liveMessageParts({
      msgid: 'q', chattype: 'single', from: { userid: 'alice' }, msgtype: 'text', text: { content: '看这个' },
      quote: { msgtype: 'image', image: { url: 'https://example.invalid/q', aeskey: 'qk' } },
    })
    expect(quoted.text).toBe('[引用] [引用图片] img_wecom_0\n看这个')
    expect(quoted.images).toEqual([{ key: 'img_wecom_0', marker: '[引用图片] img_wecom_0', kind: 'image', url: 'https://example.invalid/q', aeskey: 'qk' }])
  })

  it('refuses a malformed callback instead of creating a Trigger', () => {
    expect(liveTrigger({ headers: { req_id: 'req-5' }, body: { ...MESSAGE, msgid: '' } })).toBeUndefined()
    expect(liveTrigger({ headers: { req_id: 'req-6' }, body: { ...MESSAGE, text: { content: '   ' } } }))
      .toBeUndefined()
    expect(liveTrigger({ headers: { req_id: '' }, body: MESSAGE })).toBeUndefined()
  })

  it('keeps mixed text and image items in order with numbered markers', () => {
    const parts = liveMessageParts({
      msgid: 'msg-m', chattype: 'group', chatid: 'g', from: { userid: 'alice' }, msgtype: 'mixed',
      mixed: { msg_item: [
        { msgtype: 'text', text: { content: '第一行' } },
        { msgtype: 'image', image: { url: 'https://example.invalid/0', aeskey: 'a0' } },
        { msgtype: 'text', text: { content: '第二行' } },
        { msgtype: 'image', image: { url: 'https://example.invalid/1' } },
      ] },
    })
    expect(parts.text).toBe('第一行\n[图片] img_wecom_0\n第二行\n[图片] img_wecom_1')
    expect(parts.images).toEqual([
      { key: 'img_wecom_0', marker: '[图片] img_wecom_0', kind: 'image', url: 'https://example.invalid/0', aeskey: 'a0' },
      { key: 'img_wecom_1', marker: '[图片] img_wecom_1', kind: 'image', url: 'https://example.invalid/1' },
    ])
  })
})

describe('WeCom long-connection channels', () => {
  it('fetches an @ post and replies through the topic API', async () => {
    const bot = fakeBot()
    const { ctx, received } = context()
    const run = startLive(ctx, CONFIG, new AbortController().signal, () => bot)
    bot.topic({ headers: { req_id: 'req-t' }, body: {
      msgid: 'tm-1', topic_id: 't1', from: { userid: 'alice' }, create_time: 1_700_000_000, msgtype: 'event',
      event: { eventtype: 'topic_at_bot', topic_at_bot: { post_id: 'p1' } },
    } })
    await vi.waitFor(() => expect(received).toHaveLength(1), { timeout: 5000 })
    expect(received[0]).toMatchObject({ text: '频道帖子内容', addressed: 'mention' })
    expect(received[0]!.threads).toEqual([{ source: SOURCE, id: 'topic:t1' }])
    expect(received[0]!.channel?.address).toMatchObject({
      transport: LIVE_TOPIC_TRANSPORT, topicId: 't1', postId: 'p1',
    })
    expect(await sendLiveReply(message({ channel: received[0]!.channel! }))).toBe('sent')
    expect(bot.topicSends).toEqual([{ target: { topicId: 't1', postId: 'p1' }, content: '收到，正在处理' }])
    await run.stop()
  })

  it('maps a comment reply with its parent reply id', async () => {
    const bot = fakeBot()
    const { ctx, received } = context()
    const run = startLive(ctx, CONFIG, new AbortController().signal, () => bot)
    bot.topic({ headers: { req_id: 'req-t2' }, body: {
      msgid: 'tm-2', topic_id: 't1', from: { userid: 'alice' }, create_time: 1_700_000_000, msgtype: 'event',
      event: { eventtype: 'topic_at_bot', topic_at_bot: { post_id: 'p1', reply_id: 'r1' } },
    } })
    await vi.waitFor(() => expect(received[0]).toBeDefined(), { timeout: 5000 })
    expect(received[0]).toMatchObject({ text: '频道评论内容' })
    expect(received[0]!.channel?.address).toMatchObject({
      transport: LIVE_TOPIC_TRANSPORT, topicId: 't1', postId: 'p1', parentReplyId: 'r1',
    })
    await sendLiveReply(message({ channel: received[0]!.channel! }))
    expect(bot.topicSends[0]!.target).toEqual({ topicId: 't1', postId: 'p1', parentReplyId: 'r1' })
    await run.stop()
  })

  it('downloads images and files attached to a channel post', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'wecom-live-topic-media-'))
    const bot = fakeBot()
    bot.state.topicContent = {
      post_id: 'p1', content: '看附件', create_time: 1_700_000_000, creator: { userid: 'alice' },
      image_list: [{ download_url: 'https://example.invalid/topic-image', cookie_name: 'ic', cookie_value: 'iv' }],
      inline_file_list: [{
        download_url: 'https://example.invalid/topic-file', file_name: 'spec.pdf', cookie_name: 'fc', cookie_value: 'fv',
      }],
    }
    const fetchMock = vi.fn().mockImplementation(() => Promise.resolve(new Response(PNG, {
      status: 200, headers: { 'content-type': 'image/png', 'content-length': String(PNG.length) },
    })))
    vi.stubGlobal('fetch', fetchMock)
    const { ctx, received } = context(CONFIG, testDeployment({ stateDir: directory }))
    const run = startLive(ctx, CONFIG, new AbortController().signal, () => bot)
    bot.topic({ headers: { req_id: 'req-t3' }, body: {
      msgid: 'tm-3', topic_id: 't1', from: { userid: 'alice' }, create_time: 1_700_000_000, msgtype: 'event',
      event: { eventtype: 'topic_at_bot', topic_at_bot: { post_id: 'p1' } },
    } })
    await vi.waitFor(() => expect(received).toHaveLength(1), { timeout: 5000 })
    const trigger = received[0]!
    expect(trigger.text).toMatch(/^看附件\n\[图片\] img_wecom_0\n\[文件\] spec\.pdf（已保存：.*file_wecom_0\.pdf）$/)
    expect((trigger.meta.images as { key: string }[])[0]?.key).toBe('img_wecom_0')
    expect(trigger.meta.media).toMatchObject([{ kind: 'file', name: 'spec.pdf' }])
    expect(bot.downloads).toEqual([])
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(fetchMock.mock.calls[0]).toEqual(['https://example.invalid/topic-image', { signal: expect.any(AbortSignal), headers: { cookie: 'ic=iv' } }])
    expect(fetchMock.mock.calls[1]).toEqual(['https://example.invalid/topic-file', { signal: expect.any(AbortSignal), headers: { cookie: 'fc=fv' } }])
    await run.stop()
  })
})

describe('WeCom long-connection replies', () => {
  it('answers a fresh callback passively and falls back to an active send later', async () => {
    const bot = fakeBot()
    const { ctx } = context()
    const controller = new AbortController()
    const run = startLive(ctx, CONFIG, controller.signal, () => bot)
    bot.authenticated()
    bot.message(FRAME)
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(await sendLiveReply(message())).toBe('sent')
    expect(bot.replies).toHaveLength(1)
    expect(bot.replies[0]).toEqual({ requestId: 'req-1', body: { msgtype: 'markdown', markdown: { content: '收到，正在处理' } } })
    expect(bot.sends).toHaveLength(0)

    const late = message({ id: 'out-2', channel: {
      source: SOURCE, thread: 'wecom:group:group-1',
      address: { transport: LIVE_TRANSPORT, chatId: 'group-1', userId: 'alice', reqId: 'req-old', msgId: 'msg-1', chatType: 'group' },
    } })
    expect(await sendLiveReply(late)).toBe('sent')
    expect(bot.sends).toHaveLength(1)
    expect(bot.sends[0]).toEqual({
      chatId: 'group-1', body: { msgtype: 'markdown', markdown: { content: '收到，正在处理' }, chat_type: 2 },
    })
    await run.stop()
  })

  it('sends local Markdown images and files as media after the text', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'wecom-live-reply-media-'))
    const image = join(directory, 'shot.png')
    const file = join(directory, 'report.pdf')
    await writeFile(image, PNG)
    await writeFile(file, Buffer.from('%PDF-1.4 test'))
    const bot = fakeBot()
    startLive(context().ctx, CONFIG, new AbortController().signal, () => bot)
    bot.authenticated()
    bot.message(FRAME)
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(await sendLiveReply(message({ text: `处理完成\n![截图](${image})\n[报告](${file})` }))).toBe('sent')
    expect(bot.replies).toHaveLength(1)
    expect(bot.replies[0]!.body).toEqual({ msgtype: 'markdown', markdown: { content: '处理完成' } })
    expect(bot.uploads).toEqual([
      { type: 'image', filename: 'shot.png', size: PNG.length },
      { type: 'file', filename: 'report.pdf', size: 13 },
    ])
    expect(bot.sends.map(send => send.body)).toEqual([
      { msgtype: 'image', image: { media_id: 'media-1' }, chat_type: 2 },
      { msgtype: 'file', file: { media_id: 'media-2' }, chat_type: 2 },
    ])
  })

  it('keeps an unreadable local link in the text and sends media without prose', async () => {
    const bot = fakeBot()
    startLive(context().ctx, CONFIG, new AbortController().signal, () => bot)
    expect(await sendLiveReply(message({ text: '看这个 [缺失](/definitely/missing.png)' }))).toBe('sent')
    expect(bot.sends[0]!.body).toEqual({
      msgtype: 'markdown', markdown: { content: '看这个 [缺失](/definitely/missing.png)' }, chat_type: 2,
    })
    const directory = await mkdtemp(join(tmpdir(), 'wecom-live-reply-media-'))
    const image = join(directory, 'only.png')
    await writeFile(image, PNG)
    expect(await sendLiveReply(message({ id: 'out-3', text: `![图](${image})` }))).toBe('sent')
    expect(bot.sends).toHaveLength(2)
    expect(bot.sends[1]!.body).toEqual({ msgtype: 'image', image: { media_id: 'media-1' }, chat_type: 2 })
    expect(bot.uploads).toEqual([{ type: 'image', filename: 'only.png', size: PNG.length }])
  })

  it('uses the userid for an active direct send and reports a missing connection', async () => {
    const bot = fakeBot()
    startLive(context().ctx, CONFIG, new AbortController().signal, () => bot)
    const direct = message({ channel: {
      source: SOURCE, thread: 'wecom:direct:alice',
      address: { transport: LIVE_TRANSPORT, chatId: '', userId: 'alice', reqId: 'req-9', msgId: 'msg-9', chatType: 'single' },
    } })
    expect(await sendLiveReply(direct)).toBe('sent')
    expect(bot.sends[0]).toEqual({
      chatId: 'alice', body: { msgtype: 'markdown', markdown: { content: '收到，正在处理' }, chat_type: 1 },
    })

    setLiveBot(undefined)
    await expect(sendLiveReply(direct)).rejects.toThrow('not ready')
  })

  it('does not send a reply without a chat or user id', async () => {
    const bot = fakeBot()
    startLive(context().ctx, CONFIG, new AbortController().signal, () => bot)
    const nowhere = message({ channel: {
      source: SOURCE, thread: 'wecom:direct:alice',
      address: { transport: LIVE_TRANSPORT, chatId: '', userId: '', reqId: 'req-10', msgId: 'msg-10', chatType: 'single' },
    } })
    expect(await sendLiveReply(nowhere)).toBe('gone')
    expect(bot.sends).toHaveLength(0)
  })
})

describe('WeCom long-connection images', () => {
  it('downloads an image before ingest and reads it back as an attachment', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'wecom-live-image-'))
    const bot = fakeBot()
    const { ctx, received } = context(CONFIG, testDeployment({ stateDir: directory }))
    const controller = new AbortController()
    const run = startLive(ctx, CONFIG, controller.signal, () => bot)
    bot.message({ headers: { req_id: 'req-i' }, body: {
      ...MESSAGE, msgid: 'msg-i', msgtype: 'image', image: { url: 'https://example.invalid/i', aeskey: 'aes' },
    } })
    await vi.waitFor(() => expect(received).toHaveLength(1), { timeout: 5000 })
    const trigger = received[0]!
    expect(trigger.text).toBe('[图片] img_wecom_0')
    const images = trigger.meta.images as { key: string; file: string; mediaType: string; size: number }[]
    expect(images).toHaveLength(1)
    expect(images[0]).toMatchObject({ key: 'img_wecom_0', mediaType: 'image/png', size: PNG.length })
    expect(await readFile(images[0]!.file)).toEqual(PNG)
    expect(bot.downloads).toEqual([{ url: 'https://example.invalid/i', aesKey: 'aes' }])
    await run.stop()

    const saveImage = vi.fn().mockResolvedValue({ attachmentId: 'image-id', mediaType: 'image/png', bytes: PNG.length, width: 1, height: 1 })
    const agentCtx = new Context()
    agentCtx.reflect.provide('attachments', { saveImage, imageLimits: { maxImageBytes: 1000, maxMessageImageBytes: 1000 } })
    agentCtx.reflect.provide('llm', { resolveModelInfo: vi.fn().mockResolvedValue({ inputModalities: ['text', 'image'] }) })
    const agent = { ctx: agentCtx, session: { requestHeader: () => ({ config: { provider: 'p', model: 'm' } }) }, options: {} } as unknown as Agent
    await expect(readLiveWecomImage(agent, directory, trigger, { id: 'msg-i', text: trigger.text }, 'img_wecom_0', controller.signal))
      .resolves.toMatchObject({ source_message_id: 'msg-i', image_key: 'img_wecom_0' })
    expect(saveImage).toHaveBeenCalledWith({ data: PNG, mediaType: 'image/png', name: 'img_wecom_0.png' })
    expect(liveImageType(PNG)).toEqual({ mediaType: 'image/png', ext: '.png' })
  })

  it('downloads a file and an image quoted in a text message', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'wecom-live-media-'))
    const bot = fakeBot()
    const { ctx, received } = context(CONFIG, testDeployment({ stateDir: directory }))
    const run = startLive(ctx, CONFIG, new AbortController().signal, () => bot)
    bot.message({ headers: { req_id: 'req-f' }, body: {
      ...MESSAGE, msgid: 'msg-file', msgtype: 'file',
      file: { url: 'https://example.invalid/f', aeskey: 'fk', name: 'report.pdf' },
    } })
    await vi.waitFor(() => expect(received[0]).toBeDefined(), { timeout: 5000 })
    const fileTrigger = received[0]!
    expect(fileTrigger.text).toMatch(/^\[文件\] report\.pdf（已保存：.*file_wecom_0\.png）$/)
    const media = fileTrigger.meta.media as { key: string; kind: string; file: string; size: number }[]
    expect(media[0]).toMatchObject({ key: 'file_wecom_0', kind: 'file', size: PNG.length })
    expect(await readFile(media[0]!.file)).toEqual(PNG)

    bot.message({ headers: { req_id: 'req-q' }, body: {
      ...MESSAGE, msgid: 'msg-quote', msgtype: 'text', text: { content: '看这个' },
      quote: { msgtype: 'image', image: { url: 'https://example.invalid/q' } },
    } })
    await vi.waitFor(() => expect(received).toHaveLength(2), { timeout: 5000 })
    const quoteTrigger = received[1]!
    expect(quoteTrigger.text).toBe('[引用] [引用图片] img_wecom_0\n看这个')
    expect((quoteTrigger.meta.images as { key: string }[])[0]?.key).toBe('img_wecom_0')
    await run.stop()
  })

  it('marks a failed download and refuses a key that is not in the message', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'wecom-live-image-'))
    const bot = fakeBot()
    bot.state.download = 'fail'
    const { ctx, received } = context(CONFIG, testDeployment({ stateDir: directory }))
    const run = startLive(ctx, CONFIG, new AbortController().signal, () => bot)
    bot.message({ headers: { req_id: 'req-f' }, body: {
      ...MESSAGE, msgid: 'msg-f', msgtype: 'image', image: { url: 'https://example.invalid/f' },
    } })
    await vi.waitFor(() => expect(received[0]?.text).toBe('[图片不可用]'), { timeout: 5000 })
    expect(received[0]?.meta.images).toBeUndefined()
    await run.stop()
  })
})

describe('WeCom long-connection runner', () => {
  it('reports authentication, ingests messages once, and disconnects on stop', async () => {
    const bot = fakeBot()
    const { ctx, received, reports } = context()
    const controller = new AbortController()
    const run = startLive(ctx, CONFIG, controller.signal, () => bot)
    expect(bot.state.connects).toBe(1)
    expect(reports.at(-1)).toMatchObject({ state: 'starting' })
    bot.authenticated()
    expect(reports.at(-1)).toMatchObject({ state: 'ready' })
    bot.message(FRAME)
    bot.message(FRAME)
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(received.map(trigger => trigger.id)).toEqual([wecomTriggerId('msg-1')])
    await run.stop()
    expect(bot.state.disconnects).toBe(1)
  })

  it('pauses without credentials and sends nothing', () => {
    const bot = fakeBot()
    const { ctx, reports } = context()
    startLive(ctx, WecomConfigSchema.parse({ mode: 'live' }), new AbortController().signal, () => bot)
    expect(bot.state.connects).toBe(0)
    expect(reports.at(-1)).toMatchObject({ state: 'paused' })
  })

  it('reports an SDK error as Source health', async () => {
    const bot = fakeBot()
    const { ctx, reports } = context()
    startLive(ctx, CONFIG, new AbortController().signal, () => bot)
    bot.failed(new Error('socket closed'))
    expect(reports.at(-1)).toMatchObject({ state: 'error' })
  })
})

/** Minimal WeCom long-connection peer for exercising the real SDK adapter. */
async function fakeWecom(): Promise<{
  url: string
  frames: Record<string, unknown>[]
  push(frame: unknown): void
  waitFor(predicate: (frame: Record<string, unknown>) => boolean): Promise<Record<string, unknown>>
  close(): Promise<void>
}> {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  servers.push(server)
  await new Promise<void>(resolve => server.once('listening', resolve))
  const sockets: WebSocket[] = []
  const frames: Record<string, unknown>[] = []
  server.on('connection', socket => {
    sockets.push(socket)
    socket.on('message', data => {
      const frame = JSON.parse(data.toString()) as Record<string, any>
      const respond = (body?: Record<string, unknown>): void => {
        socket.send(JSON.stringify({ errcode: 0, errmsg: 'ok', headers: { req_id: frame.headers.req_id }, ...(body ? { body } : {}) }))
      }
      if (frame.cmd === 'aibot_subscribe') { respond(); return }
      frames.push(frame)
      respond()
    })
  })
  return {
    url: `ws://127.0.0.1:${(server.address() as { port: number }).port}`,
    frames,
    push(frame) { sockets[0]?.send(JSON.stringify(frame)) },
    async waitFor(predicate) {
      const started = Date.now()
      for (;;) {
        const found = frames.find(predicate)
        if (found) return found
        if (Date.now() - started > 5000) throw new Error(`timed out waiting for frame: ${JSON.stringify(frames)}`)
        await new Promise(resolve => setTimeout(resolve, 10))
      }
    },
    close: () => new Promise(resolve => { for (const socket of sockets) socket.terminate(); server.close(() => resolve()) }),
  }
}

describe('WeCom SDK adapter', () => {
  it('authenticates over a real WebSocket, receives a message and delivers a passive reply', async () => {
    const fake = await fakeWecom()
    const config = WecomConfigSchema.parse({ mode: 'live', botId: 'bot-1', secret: 'secret-1', wsUrl: fake.url })
    const { ctx, received, reports } = context(config)
    const controller = new AbortController()
    const run = startLive(ctx, config, controller.signal, sdkLiveBot)
    try {
      const ready = Date.now() + 5000
      while (reports.at(-1)?.state !== 'ready') {
        if (Date.now() > ready) throw new Error(`SDK did not authenticate: ${JSON.stringify(reports)}`)
        await new Promise(resolve => setTimeout(resolve, 10))
      }
      fake.push({ cmd: 'aibot_msg_callback', headers: { req_id: 'req-1' }, body: MESSAGE })
      const began = Date.now()
      while (received.length === 0) {
        if (Date.now() - began > 5000) throw new Error('SDK did not deliver the message')
        await new Promise(resolve => setTimeout(resolve, 10))
      }
      expect(received[0]?.id).toBe(wecomTriggerId('msg-1'))
      expect(await sendLiveReply(message())).toBe('sent')
      const sent = await fake.waitFor(frame => frame.cmd === 'aibot_respond_msg')
      expect(sent.headers).toEqual({ req_id: 'req-1' })
      expect(sent.body).toEqual({ msgtype: 'markdown', markdown: { content: '收到，正在处理' } })
    } finally {
      await run.stop()
      await fake.close()
    }
  })

  it('rejects an invalid bot instead of hanging forever', async () => {
    const fake = await fakeWecom()
    const config = WecomConfigSchema.parse({ mode: 'live', botId: '', secret: '', wsUrl: fake.url })
    const { ctx, reports } = context(config)
    startLive(ctx, config, new AbortController().signal, sdkLiveBot)
    expect(reports.at(-1)).toMatchObject({ state: 'paused' })
    await fake.close()
  })
})
