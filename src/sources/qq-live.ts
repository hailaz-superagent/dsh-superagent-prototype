/**
 * QQ official bot long connection: the SDK adapter, message mapping, inbound media and reply sender.
 *
 * The connection is the QQ gateway WebSocket held inside the dsh-superagent process,
 * so no public callback URL, bridge or poller is involved: the SDK authenticates,
 * heartbeats and resumes the session on its own. This module maps its events to
 * Triggers, keeps inbound attachments under the Superagent state directory, and
 * sends each reply back over the same connection.
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { extname, join, resolve, sep } from 'node:path'
import { MsgType, QQBot, type ConnectionState, type QQBotInboundMessage } from '@tencent-connect/qqbot-nodejs'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ImageAttachmentRef, ImageMediaType } from '@deepseek-ai/dsh-attachment'
import type {} from '@deepseek-ai/dsh-llm'
import type { OutboundMessage, Trigger } from '../core/index.ts'
import { health, type Health, type SourceContext } from './host.ts'
import { handleQqControl } from './qq-pair.ts'
import { qqDirectThread, qqGroupThread, qqImageKeys, qqThreadKey, qqTriggerId, splitQqText, SOURCE } from './qq-shared.ts'
import type { QqConfig } from './qq.ts'

/** Address marker that routes a reply through the in-process long connection. */
export const QQ_TRANSPORT = 'live'
/** QQ accepts a passive reply to a message for about five minutes after it arrives. */
export const QQ_PASSIVE_WINDOW_MS = 5 * 60_000
/** QQ accepts at most five passive replies to one message; later parts of a long reply use active messages. */
export const QQ_PASSIVE_REPLY_LIMIT = 5
/** Cached arrival times older than this cannot open a passive reply window any more. */
const REPLY_TTL_MS = 30 * 60_000
/** Inbound media cap, checked before and after the download. */
export const MAX_QQ_MEDIA_BYTES = 20 * 1024 * 1024
/** Outbound image and file caps of the QQ Open Platform upload API. */
export const MAX_QQ_REPLY_IMAGE_BYTES = 10 * 1024 * 1024
export const MAX_QQ_REPLY_FILE_BYTES = 20 * 1024 * 1024
const DOWNLOAD_TIMEOUT_MS = 30_000

/** Connection states the SDK reports; the runner maps each one to Source health. */
export type QqConnectionState = ConnectionState

/** One inbound attachment QQ advertises on a message; its URL expires, so the bytes are kept early. */
export interface QqAttachment {
  content_type?: string
  url?: string
  filename?: string
  size?: number
  voice_wav_url?: string
  asr_refer_text?: string
}

/** One entry of a group message's @ mention list; `is_you` marks the bot itself. */
export interface QqMention {
  scope?: 'all' | 'single'
  id?: string
  user_openid?: string
  member_openid?: string
  nickname?: string
  username?: string
  bot?: boolean
  is_you?: boolean
}

/** The part of an `QQBotInboundMessage` this Source reads; the SDK adapter and tests both produce it. */
export interface QqInbound {
  kind: 'c2c' | 'group' | 'guild' | 'dm'
  messageId: string
  timestamp: string
  content: string
  author: { id: string; name?: string; isBot?: boolean }
  /** Raw gateway event type, such as `GROUP_AT_MESSAGE_CREATE`, which only arrives for a mentioned bot. */
  rawEventType?: string
  groupOpenid?: string
  attachments?: QqAttachment[]
  mentions?: QqMention[]
  /** The peer QQ resolved for a reply: a passive reply carries `msgId`, a proactive one does not. */
  replyTarget?: { scope: 'c2c' | 'group'; targetId: string; msgId?: string }
}

/** One media reference of an inbound message, before its bytes are downloaded. */
export interface QqMediaRef {
  /** Stable marker key: `img_qq_N` or `file_qq_N`. */
  key: string
  /** Exact text marker in the message, such as `[图片] img_qq_0`. */
  marker: string
  kind: 'image' | 'file'
  url: string
  name?: string
}

/** One downloaded image kept on disk for later attachment reads. */
export interface QqImageFile {
  key: string
  file: string
  mediaType: ImageMediaType
  size: number
  name?: string
}

/** One downloaded file kept on disk for the agent to inspect. */
export interface QqStoredMedia {
  key: string
  kind: 'file'
  file: string
  size: number
  name?: string
}

/** Where a reply goes: a passive reply names `msgId`, a proactive message does not. */
export interface QqReplyTarget {
  scope: 'c2c' | 'group'
  targetId: string
  msgId?: string
}

/** One local file of a reply, ready to upload as a QQ media message. */
export interface QqOutboundMedia {
  kind: 'image' | 'file'
  name: string
  data: Buffer
}

/** A Markdown link in a reply that points at an absolute local file. */
export interface QqReplyMediaLink {
  /** The whole Markdown link, so it can be removed from the text. */
  markdown: string
  /** Link label, used as the file name when the path has none. */
  label: string
  /** Absolute local path from the link. */
  path: string
}

/** Minimal long-connection client the runner needs; the SDK adapter and tests implement it. */
export interface QqBot {
  readonly connectionState: QqConnectionState
  onMessage(handler: (message: QqInbound) => void): void
  onConnection(handler: (state: QqConnectionState) => void): void
  onError(handler: (error: unknown) => void): void
  connect(): void
  disconnect(): void
  /** Sends one text message; a target with `msgId` is a passive reply, without one a proactive push. */
  sendText(target: QqReplyTarget, text: string): Promise<void>
  /**
   * Sends one Markdown message (`msg_type=2`); absent on a client that cannot.
   *
   * The platform refuses it unless the bot has the markdown permission, so the sender treats a
   * rejection as a reason to downgrade the same text to `sendText` instead of losing the reply.
   */
  sendMarkdown?(target: QqReplyTarget, content: string): Promise<void>
  /** Uploads and sends one local file, as an image or a file message; absent on a bot that cannot. */
  sendMedia?(target: QqReplyTarget, media: QqOutboundMedia): Promise<void>
}

/** Options the SDK adapter needs; the gateway and token URLs exist so a test can serve them locally. */
export interface QqCredentials {
  appId: string
  appSecret: string
  /** Whether the bot may send Markdown; it is a constructor option of the SDK, so changing it reconnects. */
  markdown?: boolean
  baseUrl?: string
  tokenBaseUrl?: string
}

/** One running long connection and its configuration, so the watcher can restart it when settings change. */
export interface QqRun {
  readonly credentials: QqCredentials
  stop(): Promise<void>
}

/** Health for one connection state: only `connected` is healthy, and `resuming` is still a reconnect. */
export function qqHealth(state: QqConnectionState): Health {
  if (state === 'connected') return { state: 'ready', detail: 'Connected to QQ' }
  if (state === 'disconnected') return { state: 'error', detail: 'The QQ gateway connection is closed' }
  if (state === 'idle') return { state: 'starting', detail: 'Waiting for the QQ connection' }
  return { state: 'starting', detail: state === 'resuming' ? 'Resuming the QQ session' : 'Connecting to QQ' }
}

const silentLogger = {
  debug: (): void => {},
  info: (): void => {},
  warn: (): void => {},
  error: (): void => {},
}

/** Narrows the SDK message to the fields this Source reads. */
export function toQqInbound(message: QQBotInboundMessage): QqInbound {
  return {
    kind: message.kind,
    messageId: message.messageId,
    timestamp: message.timestamp,
    content: message.content ?? '',
    author: {
      id: message.author.id,
      ...message.author.name ? { name: message.author.name } : {},
      ...message.author.isBot === true ? { isBot: true } : {},
    },
    ...message.rawEventType ? { rawEventType: message.rawEventType } : {},
    ...message.groupOpenid ? { groupOpenid: message.groupOpenid } : {},
    ...message.attachments?.length ? {
      attachments: message.attachments.map((item: NonNullable<QQBotInboundMessage['attachments']>[number]): QqAttachment => ({
        ...item.content_type ? { content_type: item.content_type } : {},
        ...item.url ? { url: item.url } : {},
        ...item.filename ? { filename: item.filename } : {},
        ...typeof item.size === 'number' ? { size: item.size } : {},
        ...typeof item.voice_wav_url === 'string' ? { voice_wav_url: item.voice_wav_url } : {},
        ...typeof item.asr_refer_text === 'string' ? { asr_refer_text: item.asr_refer_text } : {},
      })),
    } : {},
    ...message.mentions?.length ? { mentions: message.mentions.map(item => ({ ...item })) } : {},
    ...message.replyTarget ? { replyTarget: message.replyTarget } : {},
  }
}

/** Adapts `@tencent-connect/qqbot-nodejs` to the small interface the runner needs. */
export function sdkQqBot(credentials: QqCredentials): QqBot {
  const markdown = credentials.markdown === true
  const bot = new QQBot({
    appId: credentials.appId,
    appSecret: credentials.appSecret,
    // A bot without the platform's markdown permission must not construct with support on: the SDK
    // would send `msg_type=2` for everything and the platform would refuse it.
    markdownSupport: markdown,
    ...credentials.baseUrl ? { baseUrl: credentials.baseUrl } : {},
    ...credentials.tokenBaseUrl ? { tokenBaseUrl: credentials.tokenBaseUrl } : {},
    reconnect: { maxAttempts: Number.POSITIVE_INFINITY },
    logger: silentLogger,
  })
  let onMessage: ((message: QqInbound) => void) | undefined
  let onConnection: ((state: QqConnectionState) => void) | undefined
  let onError: ((error: unknown) => void) | undefined
  bot.on('message', (_ctx, message) => { onMessage?.(toQqInbound(message)) })
  bot.on('connection', (state: QqConnectionState) => { onConnection?.(state) })
  bot.on('error', (error: Error) => { onError?.(error) })
  const target = (peer: QqReplyTarget): { scope: 'c2c' | 'group'; targetId: string; msgId?: string } =>
    peer.msgId ? { scope: peer.scope, targetId: peer.targetId, msgId: peer.msgId } : { scope: peer.scope, targetId: peer.targetId }
  return {
    get connectionState() { return bot.connectionState },
    onMessage(handler) { onMessage = handler },
    onConnection(handler) { onConnection = handler },
    onError(handler) { onError = handler },
    // The SDK resolves `start()` when the connection ends, so only its failure is reported.
    connect() { void bot.start().catch((error: unknown) => { onError?.(error) }) },
    disconnect() { bot.stop() },
    async sendText(peer, text) {
      // The SDK's own `sendText` switches to `msg_type=2` when the bot is markdown-capable, which is
      // exactly what the downgrade path must not do: an explicit text send keeps the body plain.
      if (markdown) {
        await bot.send({ target: target(peer), msgType: MsgType.TEXT, content: text })
        return
      }
      await bot.sendText(target(peer), text)
    },
    async sendMarkdown(peer, content) {
      await bot.sendMarkdown(target(peer), content)
    },
    async sendMedia(peer, media) {
      if (media.kind === 'image') {
        await bot.sendImage(target(peer), { buffer: media.data })
        return
      }
      await bot.sendFile(target(peer), { buffer: media.data }, { fileName: media.name })
    },
  }
}

/** Removes QQ @ placeholders and the zero-width space that follows them. */
export function cleanQqText(text: string): string {
  return text.replace(/<@!?[^>]*>\u200b?/g, '').trim()
}

const mediaLabel = (kind: QqMediaRef['kind']): string => kind === 'image' ? '图片' : '文件'

const isImageName = (name: string | undefined): boolean =>
  !!name && /\.(png|jpe?g|webp|gif)$/i.test(name)

const isVoiceType = (type: string): boolean =>
  type.startsWith('voice') || type.startsWith('audio') || type.includes('silk')

/** Text and media references extracted from one inbound message. */
export interface QqMessageParts {
  text?: string
  media: QqMediaRef[]
}

/**
 * Extracts the readable parts of a QQ message.
 *
 * Images become `[图片] img_qq_N` markers and files `[文件] file_qq_N`; the runner
 * downloads them before the CDN URL expires. A voice message keeps QQ's own
 * transcription when the platform sent one, and says so when it did not, so
 * nothing disappears silently.
 */
export function qqMessageParts(message: QqInbound): QqMessageParts {
  const media: QqMediaRef[] = []
  const lines: string[] = []
  const body = cleanQqText(message.content)
  if (body) lines.push(body)
  let images = 0
  let files = 0
  for (const item of message.attachments ?? []) {
    const type = (item.content_type ?? '').toLowerCase()
    if (type.startsWith('image/') || (!type && isImageName(item.filename))) {
      const key = `img_qq_${images++}`
      const marker = `[图片] ${key}`
      media.push({ key, marker, kind: 'image', url: item.url ?? '', ...item.filename ? { name: item.filename } : {} })
      lines.push(marker)
    } else if (isVoiceType(type)) {
      const transcribed = (item.asr_refer_text ?? '').trim()
      lines.push(transcribed ? `[语音] ${transcribed}` : '[语音消息，QQ 未提供转写文本]')
    } else {
      const key = `file_qq_${files++}`
      const marker = `[文件] ${key}`
      media.push({ key, marker, kind: 'file', url: item.url ?? '', ...item.filename ? { name: item.filename } : {} })
      lines.push(marker)
    }
  }
  return { text: lines.length ? lines.join('\n') : undefined, media }
}

/** True when a group message addresses the bot, by mention list or by the event type only a mention raises. */
export function mentionsQqBot(message: QqInbound): boolean {
  if (message.mentions?.some(mention => mention.is_you === true)) return true
  return (message.rawEventType ?? '') === 'GROUP_AT_MESSAGE_CREATE'
}

function qqTime(value: string): string {
  const at = Date.parse(value)
  return Number.isFinite(at) ? new Date(at).toISOString() : new Date().toISOString()
}

/**
 * Maps one inbound QQ message to a Trigger, or returns undefined for a message this Source does not read.
 *
 * The Thread is the conversation, not the message, so a follow-up in the same direct
 * chat or group reaches the Ticket that already owns it. A group message counts as
 * addressed only when it mentions the bot; a message from another bot is never
 * human, so it can never authorize work on its own.
 */
export function qqTrigger(message: QqInbound): Trigger | undefined {
  if (message.kind !== 'c2c' && message.kind !== 'group') return undefined
  const actorId = message.author.id
  const messageId = message.messageId
  if (!actorId || !messageId) return undefined
  const group = message.kind === 'group'
  const groupOpenid = message.groupOpenid ?? ''
  if (group && !groupOpenid) return undefined
  const parts = qqMessageParts(message)
  if (!parts.text) return undefined
  const thread = group ? qqGroupThread(groupOpenid) : qqDirectThread(actorId)
  const addressed = group ? (mentionsQqBot(message) ? 'mention' as const : undefined) : 'direct' as const
  const bot = message.author.isBot === true
  return {
    id: qqTriggerId(messageId),
    source: SOURCE,
    threads: [{ source: SOURCE, id: thread }],
    actor: { source: SOURCE, id: actorId },
    human: !bot,
    ...addressed ? { addressed } : {},
    at: qqTime(message.timestamp),
    text: parts.text,
    channel: {
      source: SOURCE,
      thread: qqThreadKey(thread),
      address: {
        transport: QQ_TRANSPORT,
        kind: group ? 'group' : 'c2c',
        userId: group ? '' : actorId,
        groupOpenid: group ? groupOpenid : '',
        targetId: group ? groupOpenid : actorId,
        msgId: messageId,
      },
    },
    meta: {
      kind: group ? 'group' : 'c2c',
      msgId: messageId,
      userId: actorId,
      ...group ? { groupOpenid } : {},
      ...message.author.name ? { authorName: message.author.name } : {},
      ...bot ? { bot: true } : {},
      ...parts.media.length ? { media: parts.media } : {},
    },
  }
}

const MEDIA_TYPES: Record<string, { mediaType: ImageMediaType; ext: string }> = {
  'image/png': { mediaType: 'image/png', ext: '.png' },
  'image/jpeg': { mediaType: 'image/jpeg', ext: '.jpg' },
  'image/webp': { mediaType: 'image/webp', ext: '.webp' },
  'image/gif': { mediaType: 'image/gif', ext: '.gif' },
}
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

/** Detects the image type from its magic bytes, never from the URL or a filename. */
export function qqImageType(data: Buffer): { mediaType: ImageMediaType; ext: string } | undefined {
  if (data.length >= 8 && data.subarray(0, 8).equals(PNG)) return MEDIA_TYPES['image/png']!
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return MEDIA_TYPES['image/jpeg']!
  if (data.length >= 6 && data.subarray(0, 6).toString('ascii').startsWith('GIF8')) return MEDIA_TYPES['image/gif']!
  if (data.length >= 12 && data.subarray(0, 4).toString('ascii') === 'RIFF' && data.subarray(8, 12).toString('ascii') === 'WEBP') return MEDIA_TYPES['image/webp']!
  return undefined
}

const safePart = (value: string): string => value.replace(/[^A-Za-z0-9_-]/g, '_')

/** A saved file keeps the original extension when it has a usable one. */
function mediaExtension(...candidates: (string | undefined)[]): string {
  for (const candidate of candidates) {
    const ext = candidate ? extname(candidate).toLowerCase() : ''
    if (/^\.[a-z0-9]{1,8}$/.test(ext)) return ext
  }
  return '.bin'
}

/** The download method of the runner, so a test can serve media without the network. */
export interface QqMediaFetcher {
  download(url: string, signal: AbortSignal): Promise<{ buffer: Buffer; filename?: string }>
}

/** Downloads one attachment over HTTP; the CDN URL is public but short-lived. */
export const fetchQqMedia: QqMediaFetcher = {
  async download(url, signal) {
    const response = await fetch(url, { signal })
    if (!response.ok) throw new Error(`QQ media download failed with HTTP ${response.status}`)
    const declared = Number(response.headers.get('content-length') ?? 0)
    if (declared > MAX_QQ_MEDIA_BYTES) throw new Error('media is too large')
    const disposition = response.headers.get('content-disposition') ?? ''
    const match = /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(disposition)
    return {
      buffer: Buffer.from(await response.arrayBuffer()),
      ...match?.[1] ? { filename: decodeURIComponent(match[1].trim()) } : {},
    }
  },
}

/** Bounds a download the fetcher does not cancel, so one slow attachment cannot hold the message chain forever. */
async function withDeadline<T>(work: Promise<T>, signal: AbortSignal, ms = DOWNLOAD_TIMEOUT_MS): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  let stop: (() => void) | undefined
  const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('media download timed out')), ms) })
  const aborted = new Promise<never>((_, reject) => {
    stop = () => reject(signal.reason)
    if (signal.aborted) stop()
    else signal.addEventListener('abort', stop, { once: true })
  })
  try {
    return await Promise.race([work, timeout, aborted])
  } finally {
    if (timer) clearTimeout(timer)
    if (stop) signal.removeEventListener('abort', stop)
  }
}

/**
 * Downloads every attachment of a Trigger before its CDN URL expires.
 *
 * A failure never drops the message: the marker becomes `[图片不可用]` or
 * `[文件不可用]`, so the agent knows an attachment existed and can ask the person
 * to resend it. Images are recorded in `meta.images` for attachment reads, files in
 * `meta.media` with their saved path in the message text.
 */
export async function prepareQqMedia(ctx: Pick<SourceContext, 'deployment'>, trigger: Trigger, signal: AbortSignal,
  fetcher: QqMediaFetcher = fetchQqMedia): Promise<void> {
  const refs = trigger.meta.media as QqMediaRef[] | undefined
  if (!refs?.length) return
  const directory = join(ctx.deployment.stateDir, 'qq-media', safePart(String(trigger.meta.msgId ?? trigger.id)))
  const images: QqImageFile[] = []
  const stored: QqStoredMedia[] = []
  for (const ref of refs) {
    if (signal.aborted) break
    const label = mediaLabel(ref.kind)
    if (!ref.url) {
      trigger.text = trigger.text.replace(ref.marker, `[${label}不可用]`)
      continue
    }
    try {
      const { buffer, filename } = await withDeadline(fetcher.download(ref.url, signal), signal)
      if (buffer.length === 0 || buffer.length > MAX_QQ_MEDIA_BYTES) throw new Error('media is empty or too large')
      await mkdir(directory, { recursive: true, mode: 0o700 })
      if (ref.kind === 'image') {
        const type = qqImageType(buffer)
        if (!type) throw new Error('unsupported image content type')
        const file = join(directory, `${ref.key}${type.ext}`)
        await writeFile(file, buffer, { mode: 0o600 })
        images.push({ key: ref.key, file, mediaType: type.mediaType, size: buffer.length, ...filename ? { name: filename } : {} })
      } else {
        const name = ref.name ?? filename
        const file = join(directory, `${ref.key}${mediaExtension(filename, ref.name)}`)
        await writeFile(file, buffer, { mode: 0o600 })
        stored.push({ key: ref.key, kind: 'file', file, size: buffer.length, ...name ? { name } : {} })
        trigger.text = trigger.text.replace(ref.marker, `[文件] ${name ?? ref.key}（已保存：${file}）`)
      }
    } catch {
      trigger.text = trigger.text.replace(ref.marker, `[${label}不可用]`)
    }
  }
  trigger.meta.images = images.length ? images : undefined
  trigger.meta.media = stored.length ? stored : undefined
}

/**
 * Reads one downloaded image named by the message text and commits it as an
 * attachment for the assessing model. The same model-modality guard as the other
 * Sources applies, so a text-only model cannot claim to have seen the image.
 */
export async function readQqImage(agent: Agent, stateDir: string, trigger: Trigger,
  message: { id: string; text: string }, key: string, signal: AbortSignal):
  Promise<{ source_message_id: string; image_key: string; image: ImageAttachmentRef }> {
  if (!qqImageKeys(message.text).includes(key)) throw new Error('Choose an image key from this source message')
  const images = (trigger.meta.images as QqImageFile[] | undefined) ?? []
  const found = images.find(image => image.key === key)
  if (!found) throw new Error('The image is no longer available; it was not downloaded')
  const root = resolve(stateDir, 'qq-media')
  const file = resolve(found.file)
  if (file !== root && !file.startsWith(root + sep)) throw new Error('The image path is outside the QQ media directory')
  const attachments = agent.ctx.get('attachments')
  if (!attachments) throw new Error('Image reading is unavailable: no attachment service is mounted')
  const route = agent.session.requestHeader()?.config
  const provider = route?.provider ?? agent.options.provider
  const model = route?.model ?? agent.options.model
  const llm = agent.ctx.get('llm')
  if (!llm || !provider || !model) throw new Error('Image reading is unavailable: the current model route is unresolved')
  const info = await llm.resolveModelInfo(provider, model, signal)
  if (!info.inputModalities?.includes('image')) throw new Error(`Model ${model} does not support image input; the image has not been inspected`)
  signal.throwIfAborted()
  const data = await readFile(file)
  const max = Math.min(attachments.imageLimits.maxImageBytes, attachments.imageLimits.maxMessageImageBytes)
  if (data.length === 0 || data.length > max) throw new Error('The image is empty or exceeds the deployment byte limit')
  const type = MEDIA_TYPES[found.mediaType]
  if (!type) throw new Error('The stored image has an unsupported content type')
  signal.throwIfAborted()
  const image = await attachments.saveImage({ data, mediaType: type.mediaType, name: `${key}${type.ext}` })
  signal.throwIfAborted()
  return { source_message_id: message.id, image_key: key, image }
}

/** Arrival time of each read message, so a reply may still be passive while the platform allows it. */
const arrivals = new Map<string, number>()
/** Outbound messages already delivered, so a retried delivery is not sent twice. */
const delivered = new Set<string>()

/** The active connection, used by `channel.send` after the outbox releases a reply. */
interface QqSession { bot: QqBot; config: QqConfig; report(health: Health): void }
let session: QqSession | undefined

export function setQqSession(next: QqSession | undefined): void {
  if (session?.bot !== next?.bot) {
    arrivals.clear()
    delivered.clear()
  }
  session = next
}

export function qqSession(): QqSession | undefined {
  return session
}

/** Records that `messageId` has just arrived, which opens its passive reply window. */
export function observeQqMessage(messageId: string, now = Date.now()): void {
  if (!messageId) return
  arrivals.set(messageId, now)
  for (const [id, at] of arrivals) {
    if (now - at > REPLY_TTL_MS) arrivals.delete(id)
  }
}

/** Whether a passive reply to `messageId` is still allowed; `windowMs` of 0 follows the platform window. */
export function passiveOpen(messageId: string, windowMs = 0, now = Date.now()): boolean {
  const at = arrivals.get(messageId)
  if (at === undefined) return false
  return now - at <= (windowMs > 0 ? windowMs : QQ_PASSIVE_WINDOW_MS)
}

/** Finds the absolute local links of a reply; web links are left alone. */
export function qqReplyMediaLinks(text: string): QqReplyMediaLink[] {
  const links: QqReplyMediaLink[] = []
  for (const match of text.matchAll(/!?\[([^\]]*)\]\(([^)\s]+)\)/g)) {
    const path = match[2] ?? ''
    if (!path.startsWith('/') || path.startsWith('//')) continue
    links.push({ markdown: match[0], label: (match[1] ?? '').trim(), path })
  }
  return links
}

/** Reads one link as a local file of a size QQ accepts, or returns undefined when it is not one. */
async function readQqReplyMedia(link: QqReplyMediaLink): Promise<QqOutboundMedia | undefined> {
  try {
    const data = await readFile(link.path)
    if (data.length === 0) return undefined
    const image = qqImageType(data)
    const name = link.path.slice(link.path.lastIndexOf('/') + 1) || link.label || 'file'
    if (image) return data.length <= MAX_QQ_REPLY_IMAGE_BYTES ? { kind: 'image', name, data } : undefined
    if (data.length > MAX_QQ_REPLY_FILE_BYTES) return undefined
    return { kind: 'file', name, data }
  } catch {
    return undefined
  }
}

/**
 * Sends one reply through the live connection, idempotently by its ID.
 *
 * A fresh message is answered passively, which keeps the answer in the original
 * conversation; a late result, or one after a restart, uses a proactive message
 * instead. Text is split by the configured `maxChars`, and an absolute local
 * Markdown link becomes an image or file message, exactly as in the other IM
 * Sources. With `markdown` on, each chunk is sent as Markdown and downgraded to
 * plain text (reporting the refusal) when the platform rejects it. A proactive
 * send QQ refuses (the bot has no active-message permission) is reported as
 * Source health and thrown, so the outbox records the failure instead of
 * pretending the person was answered.
 */
export async function sendQqReply(message: OutboundMessage): Promise<'sent' | 'gone'> {
  const running = session
  if (!running) throw new Error('The QQ long connection is not ready')
  const { kind = 'c2c', userId = '', groupOpenid = '', msgId = '' } = message.channel.address
  const scope = kind === 'group' ? 'group' as const : 'c2c' as const
  const targetId = scope === 'group' ? groupOpenid : userId
  if (!targetId) return 'gone'
  if (delivered.has(message.id)) return 'sent'
  let text = message.text
  const media: QqOutboundMedia[] = []
  for (const link of qqReplyMediaLinks(text)) {
    const item = await readQqReplyMedia(link)
    if (!item) continue
    text = text.split(link.markdown).join('')
    if (!media.some(sent => sent.name === item.name)) media.push(item)
  }
  const chunks = splitQqText(text, running.config.maxChars)
  if (!chunks.length && !media.length) return 'gone'
  // Markdown needs both the setting and a client able to send it; without either, every chunk is text.
  const sendMarkdown = running.config.markdown === true ? running.bot.sendMarkdown : undefined
  const markdownRejected = (error: unknown): string =>
    `Markdown 被拒，已降级为纯文本：${(error instanceof Error ? error.message : String(error)).slice(0, 200)}`
  /**
   * Delivers one chunk, as Markdown when it is enabled.
   *
   * A refused Markdown send (the usual cause is a bot without the markdown permission on QQ Open
   * Platform) is never swallowed: the same chunk goes out as plain text and the refusal is reported
   * as Source health, so the person is still answered and the panel shows why it looked plain.
   */
  const deliver = async (target: QqReplyTarget, chunk: string): Promise<void> => {
    if (sendMarkdown) {
      try {
        await sendMarkdown.call(running.bot, target, chunk)
        return
      } catch (error) {
        running.report({ state: 'error', detail: markdownRejected(error) })
      }
    }
    await running.bot.sendText(target, chunk)
  }
  // A long reply is several passive replies at most: QQ allows five per message, and the rest go out actively.
  let passiveLeft = msgId && passiveOpen(msgId, running.config.replyWindowMs) ? QQ_PASSIVE_REPLY_LIMIT : 0
  for (const chunk of chunks) {
    if (passiveLeft > 0) {
      try {
        await deliver({ scope, targetId, msgId }, chunk)
        passiveLeft -= 1
        continue
      } catch {
        // The platform window may close while the outbox holds the reply; fall back to a proactive message.
        passiveLeft = 0
      }
    }
    try {
      await deliver({ scope, targetId }, chunk)
    } catch (error) {
      running.report(health('error', 'pollFailures', { count: '1', error: `QQ could not send an active message: ${String(error)}` }))
      throw error
    }
  }
  if (media.length && running.bot.sendMedia) {
    for (const item of media) await running.bot.sendMedia({ scope, targetId, ...msgId ? { msgId } : {} }, item)
  }
  delivered.add(message.id)
  if (delivered.size > 500) delivered.delete(delivered.values().next().value as string)
  return 'sent'
}

/** Whether a running connection still matches the stored settings. */
export const sameQqConfig = (credentials: QqCredentials, config: QqConfig): boolean =>
  credentials.appId === config.appId && credentials.appSecret === config.appSecret
  // `markdown` is a constructor option of the SDK, so a changed switch needs a new connection.
  && (credentials.markdown === true) === config.markdown

/**
 * Starts the SDK connection and feeds its messages into the Source context.
 *
 * The SDK reconnects on its own; this function reports health, maps messages,
 * keeps their attachments early and disconnects on abort. `onMessage` is serialized
 * so an assessment sees messages in arrival order.
 */
export function startQq(ctx: SourceContext, config: QqConfig, signal: AbortSignal,
  create: (credentials: QqCredentials) => QqBot = sdkQqBot): QqRun {
  const credentials: QqCredentials = { appId: config.appId, appSecret: config.appSecret, markdown: config.markdown }
  if (!credentials.appId || !credentials.appSecret) {
    ctx.report('qq', { state: 'paused', detail: 'The QQ appId or appSecret is not set' })
    return { credentials, stop: async () => {} }
  }
  let bot: QqBot
  try {
    bot = create(credentials)
  } catch (error) {
    ctx.report('qq', { state: 'error', detail: `Could not create the QQ connection: ${String(error)}` })
    return { credentials, stop: async () => {} }
  }
  const running = new AbortController()
  const stop = (): void => running.abort(signal.reason)
  signal.addEventListener('abort', stop, { once: true })
  let stopped = false
  let chain = Promise.resolve()
  // The Store deduplicates Triggers by id too; this keeps a replayed event from doing the work twice here.
  const seen = new Set<string>()
  const report = (value: Health): void => { if (!running.signal.aborted) ctx.report('qq', value) }
  setQqSession({ bot, config, report })
  bot.onConnection(state => { report(qqHealth(state)) })
  bot.onError((error: unknown) => { report({ state: 'error', detail: String(error).slice(0, 500) }) })
  bot.onMessage((message: QqInbound) => {
    chain = chain.then(async () => {
      if (running.signal.aborted) return
      if (ctx.config<QqConfig>(SOURCE) === undefined) return
      const trigger = qqTrigger(message)
      if (!trigger || seen.has(trigger.id)) return
      observeQqMessage(message.messageId)
      // A pairing code or a command is answered by the Source itself and never becomes a Trigger.
      const handled = await handleQqControl(ctx, trigger)
      if (running.signal.aborted) return
      if (handled) {
        seen.add(trigger.id)
        if (seen.size > 1000) seen.delete(seen.values().next().value as string)
        return
      }
      // Attachment URLs expire, so keep their bytes before the Trigger is queued.
      await prepareQqMedia(ctx, trigger, running.signal)
      if (running.signal.aborted) return
      await ctx.receive(trigger)
      seen.add(trigger.id)
      if (seen.size > 1000) seen.delete(seen.values().next().value as string)
    }).catch((error: unknown) => {
      report({ state: 'error', detail: String(error).slice(0, 500) })
    })
  })
  report(qqHealth(bot.connectionState))
  bot.connect()
  return {
    credentials,
    async stop() {
      if (stopped) return
      stopped = true
      running.abort()
      signal.removeEventListener('abort', stop)
      try { bot.disconnect() } catch { /* a close of an already closed socket needs no further handling */ }
      await chain
      if (qqSession()?.bot === bot) setQqSession(undefined)
    },
  }
}
