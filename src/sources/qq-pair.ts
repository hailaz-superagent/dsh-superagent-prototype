/**
 * QQ pairing codes and chat commands, handled before an inbound message becomes a Trigger.
 *
 * A person who is not on the QQ allowlist yet asks the management panel for a pairing code, sends it
 * to the bot, and is enrolled in the Policy; `/status`, `/stop`, `/retry` and `/md` let a person
 * already on the list steer the tickets of the conversation they are writing in, or check how a
 * Markdown reply renders. Neither path creates a Trigger, and every answer is queued under the
 * deterministic id `qq-cmd:<messageId>`, so a gateway replay of the same message is answered once.
 */
import { randomInt } from 'node:crypto'
import { liveTicket, type OutboundMessage, type Ticket, type Trigger } from '../core/index.ts'
import { record } from '../kv.ts'
import type { SourceContext } from './host.ts'
import { SOURCE } from './qq-shared.ts'
import type { QqConfig } from './qq.ts'

/** One pairing code offered by the panel, stored under {@link PAIRING} in the Source KV. */
export interface QqPairing {
  /** The eight characters as stored: uppercase letters and digits, without the display hyphen. */
  code: string
  /** When the panel generated it, ISO 8601. */
  createdAt: string
  /** When it stops enrolling anyone, ISO 8601: {@link PAIRING_TTL_MS} after `createdAt`. */
  expiresAt: string
  /** When it enrolled someone, ISO 8601; a used code never enrolls a second person. */
  usedAt?: string
}

/**
 * KV key of the QQ Source's single pairing code: `qq-pair`.
 *
 * The value is one {@link QqPairing} object, and the panel that generates a code writes it here; the
 * Source reads it on every inbound message. The record of a spent code stays (with `usedAt`) until
 * the panel replaces it, so sending a used code again is answered instead of being read as work.
 */
export const PAIRING = record<QqPairing>('qq-pair')

/** How long a generated code stays usable: ten minutes. */
export const PAIRING_TTL_MS = 10 * 60_000

/** Length of a pairing code as typed, without the display hyphen. */
export const PAIRING_CODE_LENGTH = 8

/**
 * Characters a code is built from: uppercase letters and digits, without the look-alikes `I`, `O`,
 * `0` and `1`, which a person copying a code by hand would mistype. Validation still accepts any
 * uppercase letter or digit, so a code generated elsewhere is recognized too.
 */
const PAIRING_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'

/** Picks an index below `bound`; tests pass a deterministic function instead of the cryptographic one. */
export type PairingRandom = (bound: number) => number

const randomIndex: PairingRandom = bound => randomInt(bound)

/** Eight random characters of {@link PAIRING_ALPHABET}; the stored form carries no hyphen. */
export function generatePairingCode(random: PairingRandom = randomIndex): string {
  let code = ''
  for (let index = 0; index < PAIRING_CODE_LENGTH; index += 1) {
    code += PAIRING_ALPHABET[random(PAIRING_ALPHABET.length)] ?? 'A'
  }
  return code
}

/** A new code with its lifetime, which the panel stores under {@link PAIRING}. */
export function newPairing(now: Date = new Date(), random: PairingRandom = randomIndex): QqPairing {
  return {
    code: generatePairingCode(random),
    createdAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + PAIRING_TTL_MS).toISOString(),
  }
}

/** The form a person reads and sends: `XXXX-XXXX`. */
export function formatPairingCode(code: string): string {
  return `${code.slice(0, 4)}-${code.slice(4)}`
}

/**
 * The code a message carries, normalized to the stored form (uppercase, no hyphen), or undefined when
 * the text is not code-shaped at all.
 *
 * A code may be sent with or without its hyphen and with surrounding whitespace; anything else, such
 * as the same eight characters inside a sentence, is an ordinary message and never enrolls anyone.
 */
export function parsePairingCode(text: string): string | undefined {
  const compact = text.replace(/[\s\u3000\-\uFF0D]/g, '').toUpperCase()
  return /^[A-Z0-9]{8}$/.test(compact) ? compact : undefined
}

/** What one inbound message is, as far as pairing is concerned. */
export type PairingCheck = 'none' | 'match' | 'expired' | 'used'

/**
 * Classifies a message against the stored code: `none` when it is not the stored code (an ordinary
 * message), `expired` or `used` when it is the stored code but can no longer enroll, and `match`.
 */
export function checkPairing(pairing: QqPairing | undefined, text: string, now = Date.now()): PairingCheck {
  const code = parsePairingCode(text)
  if (!pairing || !code || code !== pairing.code) return 'none'
  if (pairing.usedAt) return 'used'
  if (Date.parse(pairing.expiresAt) <= now) return 'expired'
  return 'match'
}

/** The record of a code that just enrolled someone; it stays stored so a resent code reads as used. */
export function spendPairing(pairing: QqPairing, now: Date = new Date()): QqPairing {
  return { ...pairing, usedAt: now.toISOString() }
}

/** The commands a person on the allowlist can send; any other text is ordinary work. */
export type QqCommand = 'status' | 'stop' | 'retry' | 'md'

/**
 * Reads a command from a message: `/status`, `/stop`, `/retry` or `/md`, ignoring case, a leading
 * full-width slash `／`, and arguments after the command word. Anything else is no command.
 */
export function parseQqCommand(text: string): QqCommand | undefined {
  const normalized = text.trim().replace(/^／/, '/')
  const match = /^\/(status|stop|retry|md)(?:\s|$)/i.exec(normalized)
  return match ? (match[1] ?? '').toLowerCase() as QqCommand : undefined
}

/** Replies this module sends; the panel shows the same wording, so a person can ask for them there. */
export const QQ_ENROLLED = '已把你加入名单，现在可以直接派活了'
export const QQ_CODE_SPENT = '这个配对码已失效，请在面板重新生成'
export const QQ_ENROLL_FAILED = '加入名单失败，请稍后再试'
export const QQ_NOT_ALLOWED = '你不在名单里，请先在面板生成配对码'
export const QQ_NO_TICKETS = '当前没有进行中的工单'
export const QQ_NO_STOP = '没有可停止的工单'
export const QQ_NO_RETRY = '没有可重试的工单'

/** Answer to `/md` while the Markdown switch is off: it says how to turn it on instead of sending raw Markdown. */
export const QQ_MD_OFF = 'Markdown 未开启：请在面板打开 QQ Source 的 Markdown 开关（需机器人已开通权限）'

/**
 * The `/md` sample: every Markdown construct the platform might render, so one look at the phone
 * shows what works. The table is the interesting row — QQ does not promise to render tables.
 */
export const QQ_MD_SAMPLE = [
  '# Markdown 渲染自检',
  '',
  '## 二级标题',
  '',
  '这段是**加粗**、*斜体*，行内代码写作 `pnpm typecheck`。',
  '',
  '1. 有序列表第一项',
  '2. 有序列表第二项',
  '',
  '- 无序列表项',
  '',
  '| 项目 | 期望效果 |',
  '| --- | --- |',
  '| 表格 | QQ 不保证渲染，需实测 |',
  '| 降级 | 无权限时自动改发纯文本 |',
].join('\n')

/** How each worker report reads in a chat line; an unknown state is shown as the state itself. */
const REPORT_TEXT: Record<string, string> = {
  progress: '进行中', waiting: '等待回复', ready: '已就绪', blocked: '受阻', failed: '失败', dropped: '已放弃', pending: '排队中',
}

/** The status of a ticket's latest Assignment, as one chat line says it. */
export function ticketStatus(ticket: Ticket): string {
  const assignment = ticket.assignments.at(-1)
  if (!assignment) return '待认领'
  if (assignment.state === 'pending') return REPORT_TEXT.pending ?? '排队中'
  if (assignment.state === 'ended') return '已结束'
  return REPORT_TEXT[assignment.report?.state ?? 'progress'] ?? assignment.report?.state ?? '进行中'
}

/** A timestamp as the deployment's clock reads it: `MM-DD HH:mm`, or the value unchanged when it does not parse. */
export function formatQqTime(value: string): string {
  const at = new Date(value)
  if (!Number.isFinite(at.getTime())) return value
  const two = (part: number): string => String(part).padStart(2, '0')
  return `${two(at.getMonth() + 1)}-${two(at.getDate())} ${two(at.getHours())}:${two(at.getMinutes())}`
}

/** The first eight characters of a ticket id, as chat lines and the panel show it. */
export const shortQqTicketId = (id: string): string => id.slice(0, 8)

/** A chat answer queued under the deterministic id of the message it answers. */
function reply(ctx: SourceContext, trigger: Trigger, text: string): void {
  const channel = trigger.channel
  if (!channel) return
  const message: OutboundMessage = { id: `qq-cmd:${String(trigger.meta.msgId ?? trigger.id)}`, channel, text, kind: 'reply' }
  ctx.notify(message)
}

/** Whether this sender may use commands: only a person already on the QQ allowlist. */
function allowed(ctx: SourceContext, id: string): boolean {
  return ctx.policy.allowed(SOURCE).some(entry => entry.id === id)
}

/**
 * The tickets of one conversation: the ones its Thread subscribes to, and the ones whose Channels name
 * it. Ended tickets keep their Subscription, so this also finds the ticket `/retry` works on.
 */
function threadTickets(ctx: SourceContext, thread: string): Ticket[] {
  const ids = new Set(ctx.threads.get(thread)?.subscriptions ?? [])
  for (const ticket of ctx.tickets.open()) {
    if (ticket.channels.some(channel => channel.thread === thread)) ids.add(ticket.id)
  }
  return [...ids].flatMap(id => {
    const ticket = ctx.tickets.get(id)
    return ticket ? [ticket] : []
  })
}

const newestFirst = (tickets: Ticket[]): Ticket[] =>
  [...tickets].sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))

/** Answers `/status` with the open tickets of this conversation, or says there are none. */
function replyStatus(ctx: SourceContext, trigger: Trigger): void {
  const thread = trigger.channel?.thread ?? ''
  const open = newestFirst(threadTickets(ctx, thread).filter(liveTicket))
  if (!open.length) {
    reply(ctx, trigger, QQ_NO_TICKETS)
    return
  }
  const lines = open.map(ticket =>
    `• ${shortQqTicketId(ticket.id)} ${ticket.title} · ${ticketStatus(ticket)} · 更新 ${formatQqTime(ticket.updatedAt)}`)
  reply(ctx, trigger, [`进行中的工单 ${open.length} 个：`, ...lines].join('\n'))
}

/** Stops every open ticket of this conversation, as the panel's stop action does. */
function replyStop(ctx: SourceContext, trigger: Trigger): void {
  const thread = trigger.channel?.thread ?? ''
  const open = newestFirst(threadTickets(ctx, thread).filter(liveTicket))
  if (!open.length) {
    reply(ctx, trigger, QQ_NO_STOP)
    return
  }
  for (const ticket of open) ctx.tickets.stop(ticket.id, 'stopped from QQ')
  reply(ctx, trigger, `已停止 ${open.map(ticket => shortQqTicketId(ticket.id)).join('、')}`)
}

/**
 * Retries the newest ticket of this conversation that accepts a retry, as the panel's retry action
 * does: the engine retries an open ticket whose worker last reported failed or blocked (or whose
 * Input delivery failed), so each candidate is offered in turn and a refused one changes nothing.
 */
function replyRetry(ctx: SourceContext, trigger: Trigger): void {
  const thread = trigger.channel?.thread ?? ''
  for (const ticket of newestFirst(threadTickets(ctx, thread))) {
    try {
      ctx.tickets.retry(ticket.id)
    } catch {
      continue
    }
    reply(ctx, trigger, `已重试 ${shortQqTicketId(ticket.id)}`)
    return
  }
  reply(ctx, trigger, QQ_NO_RETRY)
}

/**
 * Answers `/md`: with the Markdown switch off it says how to turn it on instead of sending a sample
 * that would arrive as raw `**` and `|` symbols; with it on the sample goes out through the ordinary
 * reply path, so the check also exercises the real Markdown send (including the downgrade).
 */
function replyMarkdownSample(ctx: SourceContext, trigger: Trigger): void {
  // Read the settings now: the switch may have changed since the connection was made.
  const config = ctx.config<QqConfig>(SOURCE)
  reply(ctx, trigger, config?.markdown === true ? QQ_MD_SAMPLE : QQ_MD_OFF)
}

/** Adds the sender to the QQ allowlist and marks the code spent, once the enrollment is saved. */
async function enroll(ctx: SourceContext, trigger: Trigger, pairing: QqPairing): Promise<void> {
  const name = typeof trigger.meta.authorName === 'string' ? trigger.meta.authorName : undefined
  try {
    await ctx.policy.enroll(SOURCE, { id: trigger.actor.id, ...name ? { name } : {} })
  } catch (error) {
    ctx.report('qq', { state: 'error', detail: `Could not enroll the QQ sender: ${String(error)}`.slice(0, 500) })
    reply(ctx, trigger, QQ_ENROLL_FAILED)
    return
  }
  ctx.state.set(PAIRING, spendPairing(pairing))
  reply(ctx, trigger, QQ_ENROLLED)
}

/**
 * Handles one mapped inbound message before it becomes a Trigger.
 *
 * A pairing code is checked first: a valid one enrolls its sender, a spent or expired one is refused,
 * and a message that is neither is read as a command when it is one. Returns true when this message
 * was answered here and must not be ingested; false leaves it to the ordinary Trigger path.
 */
export async function handleQqControl(ctx: SourceContext, trigger: Trigger): Promise<boolean> {
  if (!trigger.human || !trigger.channel) return false
  const pairing = ctx.state.get(PAIRING)
  const check = checkPairing(pairing, trigger.text)
  if (check === 'match' && pairing) {
    await enroll(ctx, trigger, pairing)
    return true
  }
  if (check !== 'none') {
    reply(ctx, trigger, QQ_CODE_SPENT)
    return true
  }
  const command = parseQqCommand(trigger.text)
  if (!command) return false
  if (!allowed(ctx, trigger.actor.id)) {
    reply(ctx, trigger, QQ_NOT_ALLOWED)
    return true
  }
  if (command === 'status') replyStatus(ctx, trigger)
  else if (command === 'stop') replyStop(ctx, trigger)
  else if (command === 'md') replyMarkdownSample(ctx, trigger)
  else replyRetry(ctx, trigger)
  return true
}
