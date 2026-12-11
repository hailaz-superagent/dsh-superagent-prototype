/** Cordis plugin entry for the QQ Source: registers the kind and runs its long connection. */
import type { Context } from '@deepseek-ai/cordis'
import { sourceContext } from './sources/host.ts'
import { qqKind, watchQq } from './sources/qq.ts'

export { QqConfigSchema, qqKind, watchQq } from './sources/qq.ts'
export type { QqConfig } from './sources/qq.ts'
export {
  MAX_QQ_MEDIA_BYTES, MAX_QQ_REPLY_FILE_BYTES, MAX_QQ_REPLY_IMAGE_BYTES, QQ_PASSIVE_WINDOW_MS, QQ_TRANSPORT, cleanQqText, fetchQqMedia,
  mentionsQqBot, observeQqMessage, passiveOpen, prepareQqMedia, qqHealth, qqImageType, qqMessageParts, qqReplyMediaLinks, qqTrigger,
  readQqImage, sameQqConfig, sdkQqBot, sendQqReply, setQqSession, qqSession, startQq, toQqInbound,
} from './sources/qq-live.ts'
export type {
  QqAttachment, QqBot, QqConnectionState, QqCredentials, QqImageFile, QqInbound, QqMediaFetcher, QqMediaRef, QqMention, QqMessageParts,
  QqOutboundMedia, QqReplyMediaLink, QqReplyTarget, QqRun, QqStoredMedia,
} from './sources/qq-live.ts'
export { DEFAULT_QQ_MAX_CHARS, SOURCE, qqDirectThread, qqGroupThread, qqImageKeys, qqThreadKey, qqTriggerId, splitQqText } from './sources/qq-shared.ts'

export const name = 'dsh-superagent-qq'
export const inject = ['orchestrator']
export function apply(ctx: Context): void {
  ctx.effect(() => ctx.orchestrator.sources.register(qqKind), 'qq: source kind')
  ctx.effect(() => {
    const source = sourceContext(ctx.orchestrator, qqKind)
    const controller = new AbortController()
    // An unhandled rejection would terminate the DSH process; surface it as Source health.
    const running = watchQq(source, controller.signal)
      .catch((error: unknown) => { source.report('qq', { state: 'error', detail: String(error) }) })
    return async () => { controller.abort(); await running }
  })
}
