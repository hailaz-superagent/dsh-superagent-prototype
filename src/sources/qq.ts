/**
 * QQ (official bot) Source.
 *
 * Messages arrive over the official QQ bot WebSocket long connection held in this
 * process and replies go back over the same connection: a passive reply to the
 * message that started the work while the platform window is open, a proactive
 * message afterwards. The shape follows the WeCom Source, so both kinds behave the
 * same way in the panel, the Policy and the admission table.
 */
import { z } from 'zod'
import { pause } from './poll.ts'
import { health, type SourceContext } from './host.ts'
import { readQqImage, sameQqConfig, sendQqReply, startQq, type QqRun } from './qq-live.ts'
import { qqImageKeys, qqTriggerId, SOURCE } from './qq-shared.ts'
import type { ChannelLink, ContextPart, SourceChannel, SourceKind, SourcePolicyPart, ThreadContext, VariableSpec } from './kind.ts'

export { SOURCE, qqTriggerId } from './qq-shared.ts'

export const QqConfigSchema = z.object({
  /** QQ Open Platform bot AppID; empty leaves the Source paused instead of connecting. */
  appId: z.string().trim().max(64).default(''),
  /** QQ Open Platform bot AppSecret; stored in the 0600 Superagent state database, never shown back. */
  appSecret: z.string().max(256).default(''),
  /** Whether direct (C2C) messages are received. */
  directMessages: z.boolean().default(true),
  /** Whether group messages that mention the bot are received. */
  groups: z.boolean().default(true),
  /**
   * Whether replies go out as Markdown (`msg_type=2`) instead of plain text (`msg_type=0`).
   *
   * The bot must have the markdown permission on the QQ Open Platform; without it the platform
   * refuses the send, so turning this on for a bot that lacks the permission makes replies fail
   * (they are downgraded to plain text, but the refusal is reported as Source health).
   */
  markdown: z.boolean().default(false),
  /** Longest text of one reply; a longer reply is split into several messages. */
  maxChars: z.number().int().min(200).max(2_000).default(1_500),
  /** How long after a message arrives its passive reply stays usable; 0 follows the platform window. */
  replyWindowMs: z.number().int().min(0).max(3_600_000).default(0),
}).strict()
export type QqConfig = z.infer<typeof QqConfigSchema>

const AllowedSchema = z.object({
  allowed: z.array(z.object({
    id: z.string().trim().min(1).max(128),
    name: z.string().trim().max(100).optional(),
  }).strict()).default([]),
}).strict()

const policy: SourcePolicyPart<z.infer<typeof AllowedSchema>> = {
  schema: AllowedSchema,
  fields: [{
    key: 'allowed', type: 'rows', label: { zh: '允许派活的 QQ 用户', en: 'QQ users allowed to ask' },
    hint: {
      zh: '只有名单里的 QQ openid 能通过 QQ 发起工作。群里必须 @ 机器人；单聊按 Source 配置决定是否接收。',
      en: 'Only QQ openids on this list may originate work through QQ. Group messages must mention the bot; direct messages follow the Source configuration.',
    },
    columns: [
      { key: 'id', type: 'text', label: { zh: 'QQ openid', en: 'QQ openid' } },
      { key: 'name', type: 'text', optional: true, label: { zh: '备注名', en: 'Display name' } },
    ],
  }],
  explicit: {
    zh: '名单里的 QQ 用户在群里 @ 机器人，或给机器人发单聊消息。',
    en: 'A QQ user on the list mentions the bot in a group, or messages it directly.',
  },
  rows: () => [
    {
      id: 'group', label: { zh: '群聊 @', en: 'Group @' },
      note: { zh: '仅 @ 机器人', en: '@ only' },
      cells: { listedUnaddressed: false, unlistedAddressed: true, unlistedUnaddressed: false },
    },
    {
      id: 'direct', label: { zh: '单聊', en: 'Direct message' },
      note: { zh: '接收单聊', en: 'Direct messages received' },
      cells: { listedUnaddressed: false, unlistedAddressed: true, unlistedUnaddressed: false },
    },
  ],
}

const variables: readonly VariableSpec[] = [
  { key: 'DSH_SUPERAGENT_QQ_CHAT', description: { zh: '触发工单的 QQ 会话（群 openid 或用户 openid）；不是来自 QQ 时为空', en: 'The QQ conversation (group openid or user openid) that started the ticket; empty when the ticket did not start on QQ' } },
  { key: 'DSH_SUPERAGENT_QQ_ACCOUNT', description: { zh: '触发工单的 QQ 用户 openid', en: 'The QQ openid that started the ticket' } },
]

/** The conversation kind of a Trigger, as recorded in its meta. */
function chatKind(meta: Record<string, unknown>): 'group' | 'direct' | undefined {
  if (meta.kind === 'group') return 'group'
  if (meta.kind === 'c2c') return 'direct'
  return undefined
}

const threadContext: ThreadContext<QqConfig> = {
  messageId: trigger => String(trigger.meta.msgId ?? ''),
  async read(_commands, trigger, _part, cursor): Promise<ContextPart> {
    if (cursor !== undefined) return { messages: [], body: { messages: [] } }
    const message = {
      id: String(trigger.meta.msgId ?? ''), from: trigger.actor.id, at: trigger.at, text: trigger.text,
      ...trigger.meta.bot === true ? { bot: true as const } : {},
    }
    return { messages: [message], body: { messages: [message] } }
  },
  images: qqImageKeys,
  image: (agent, _commands, trigger, message, key, stateDir, signal) =>
    readQqImage(agent, stateDir, trigger, message, key, signal),
}

const channel: SourceChannel<QqConfig> = {
  allowed(address, config) {
    return address.kind !== 'c2c' || config.directMessages
  },
  async send(_host, message) {
    return sendQqReply(message)
  },
  link(address: Record<string, string>): ChannelLink {
    return {
      url: '', label: { zh: 'QQ 消息', en: 'QQ message' },
      ...address.msgId ? { triggerId: qqTriggerId(address.msgId) } : {},
    }
  },
}

export const qqKind: SourceKind<QqConfig> = {
  kind: SOURCE,
  title: { zh: 'QQ', en: 'QQ' },
  description: {
    zh: '通过 QQ 官方机器人长连接接收单聊消息和群里 @ 机器人的消息，并用同一条连接回复。长连接由 dsh-superagent 进程直接保持，无需公网回调；同一个机器人 AppID 只能有一条连接。',
    en: 'Receives direct messages and group @-mentions through the official QQ bot long connection, and replies over it. The connection is held by dsh-superagent itself, so no public callback is needed; one bot AppID supports only one connection.',
  },
  schema: QqConfigSchema,
  fields: [
    {
      key: 'appId', type: 'text', label: { zh: '机器人 AppID', en: 'Bot AppID' },
      hint: {
        zh: 'QQ 开放平台机器人的 AppID。同一个 AppID 只能有一条长连接，启用前请停掉其他客户端。',
        en: 'AppID of the QQ Open Platform bot. One AppID supports one long connection, so stop any other client before enabling this Source.',
      },
    },
    {
      key: 'appSecret', type: 'text', label: { zh: '机器人 AppSecret', en: 'Bot AppSecret' },
      hint: {
        zh: 'QQ 开放平台机器人的 AppSecret，保存在本机 0600 的 Superagent 状态库中；留空表示不连接。不要写进仓库或聊天记录。',
        en: 'AppSecret of the QQ Open Platform bot, stored in the local 0600 Superagent state database; empty means no connection. Never commit or paste it.',
      },
    },
    {
      key: 'directMessages', type: 'switch',
      label: { zh: '接收单聊', en: 'Receive direct messages' },
      hint: { zh: '关闭后只接收群里 @ 机器人的消息。', en: 'When off, only group @-mentions are received.' },
    },
    {
      key: 'groups', type: 'switch',
      label: { zh: '接收群聊', en: 'Receive group messages' },
      hint: { zh: '关闭后不再处理任何群消息，只保留单聊。', en: 'When off, no group message is handled; direct messages stay on.' },
    },
    {
      key: 'markdown', type: 'switch',
      label: { zh: 'Markdown 出站', en: 'Markdown replies' },
      hint: {
        zh: '开启后回复以 Markdown（msg_type=2）发送，标题、加粗、列表、表格才会渲染；机器人需先在 QQ 开放平台开通 markdown 权限，未开通时开启会让发送失败（失败会降级为纯文本并上报错误）。可用 /md 命令自检渲染效果。',
        en: 'When on, replies are sent as Markdown (msg_type=2), so headings, bold text, lists and tables render; the bot must have the markdown permission on the QQ Open Platform, and turning this on without it makes sends fail (a refused send is downgraded to plain text and reported as an error). Send /md to check what renders.',
      },
    },
    {
      key: 'maxChars', type: 'number', advanced: true, min: 200, max: 2_000,
      label: { zh: '回复切块阈值 / 字符', en: 'Reply chunk size / characters' },
      hint: { zh: '一条回复超过这个长度会被切成多条消息依次发送；默认 1500。', en: 'A longer reply is split into several messages sent in order; defaults to 1500.' },
    },
    {
      key: 'replyWindowMs', type: 'number', advanced: true, min: 0, max: 3_600_000,
      label: { zh: '被动回复窗口 / 毫秒', en: 'Passive reply window / ms' },
      hint: {
        zh: '在这个时间内到达的消息用被动回复（跟着原消息）；0 表示跟随 QQ 平台窗口（约 5 分钟），更晚的回复改走主动消息。',
        en: 'A message that arrived within this window is answered passively, in the original conversation; 0 follows the QQ platform window (about 5 minutes), and later replies use an active message.',
      },
    },
  ],
  health: ['qq'],
  scope({ meta }, config) {
    const kind = chatKind(meta)
    if (kind === 'group') return config.groups
      ? { listened: true, observed: false, row: 'group' }
      : { listened: false, reason: 'qq_groups_off' }
    if (kind === 'direct') return config.directMessages
      ? { listened: true, observed: false, row: 'direct' }
      : { listened: false, reason: 'qq_direct_messages_off' }
    return { listened: false, reason: 'qq_unsupported_chat' }
  },
  channel,
  threadContext,
  policy,
  environment: {
    variables,
    values: ({ trigger }) => ({
      DSH_SUPERAGENT_QQ_CHAT: trigger?.source === SOURCE
        ? String(trigger.meta.groupOpenid ?? trigger.meta.userId ?? trigger.actor.id)
        : '',
      DSH_SUPERAGENT_QQ_ACCOUNT: trigger?.source === SOURCE ? trigger.actor.id : '',
    }),
  },
}

/**
 * Runs the long connection until aborted.
 *
 * The SDK reconnects on its own, so each tick only rereads the settings: a changed
 * AppID or AppSecret stops the old connection and starts a new one within a tick,
 * and disabling the Source stops it without a restart.
 */
export async function watchQq(ctx: SourceContext, signal: AbortSignal): Promise<void> {
  let run: QqRun | undefined
  const stopRun = async (): Promise<void> => {
    const running = run
    run = undefined
    await running?.stop()
  }
  await ctx.ready
  // Setup restarts Superagent once accounts resolve; until then no Source transport runs.
  if (!ctx.configured()) {
    ctx.report('qq', health('paused', 'setupPending'))
    return
  }
  try {
    while (!signal.aborted) {
      const config = ctx.config<QqConfig>(SOURCE)
      if (config === undefined) {
        await stopRun()
        ctx.report('qq', health('paused', 'sourceOff'))
      } else if (!run || !sameQqConfig(run.credentials, config)) {
        await stopRun()
        run = startQq(ctx, config, signal)
      }
      await pause(3_000, signal)
    }
  } finally {
    await stopRun()
  }
}
