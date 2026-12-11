/** Values shared by the QQ Source kind and its long-connection runner. */

/** Source kind ID, also the prefix of every Trigger id, Thread key and channel thread this Source creates. */
export const SOURCE = 'qq'

/**
 * Stable Trigger id for one QQ message, as `qq:<messageId>`.
 *
 * The gateway replays the events a RESUME did not acknowledge, and the same
 * message can also arrive twice after a reconnect. A deterministic id lets the
 * Store deduplicate it instead of opening a second Ticket.
 */
export const qqTriggerId = (messageId: string): string => `${SOURCE}:${messageId}`

/** Thread of one direct conversation, keyed by the sender's QQ openid. */
export const qqDirectThread = (userId: string): string => `direct:${userId}`

/** Thread of one group conversation, keyed by the group openid. */
export const qqGroupThread = (groupOpenid: string): string => `group:${groupOpenid}`

/**
 * Thread key of the domain (`qq:direct:<openid>` or `qq:group:<openid>`), which is
 * also the `thread` of a channel address: the Store and the Thread heap use the
 * same key, so a reply reaches the conversation that started the work.
 */
export const qqThreadKey = (thread: string): string => `${SOURCE}:${thread}`

/** Image keys the Source embeds in a message's text, in message order. */
export function qqImageKeys(text: string): string[] {
  return [...new Set(text.match(/\bimg_qq_\d+\b/g) ?? [])]
}

/** Longest text QQ sends in one reply before the Source splits it into several messages. */
export const DEFAULT_QQ_MAX_CHARS = 1_500

/**
 * Splits a reply into messages of at most `maxChars` characters.
 *
 * Paragraphs are packed whole where they fit, long paragraphs are cut at
 * sentence boundaries, and a single sentence longer than the limit is cut
 * between characters; nothing is dropped, so a long answer arrives in order
 * instead of being refused.
 */
export function splitQqText(text: string, maxChars = DEFAULT_QQ_MAX_CHARS): string[] {
  const limit = Math.max(1, Math.floor(maxChars))
  const chunks: string[] = []
  const push = (value: string): void => {
    const trimmed = value.trim()
    if (trimmed) chunks.push(trimmed)
  }
  const hard = (paragraph: string): void => {
    let buffer = ''
    for (const char of Array.from(paragraph)) {
      if (buffer && buffer.length + char.length > limit) { push(buffer); buffer = char }
      else buffer += char
    }
    push(buffer)
  }
  let current = ''
  for (const paragraph of text.split(/\n{2,}/)) {
    if (paragraph.length > limit) {
      push(current)
      current = ''
      const sentences = paragraph.match(/[^。！？.!?\n]+[。！？.!?]?|[^\n]+\n?/g) ?? [paragraph]
      let packed = ''
      for (const sentence of sentences) {
        const candidate = packed ? `${packed}\n${sentence}` : sentence
        if (candidate.length <= limit) { packed = candidate; continue }
        push(packed)
        if (sentence.length <= limit) packed = sentence
        else { hard(sentence); packed = '' }
      }
      push(packed)
      continue
    }
    const candidate = current ? `${current}\n\n${paragraph}` : paragraph
    if (candidate.length <= limit) current = candidate
    else { push(current); current = paragraph }
  }
  push(current)
  return chunks.length ? chunks : [text.trim()].filter(Boolean)
}
