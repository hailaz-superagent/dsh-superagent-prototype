/** Word counting and string formatting utilities for IM message limits and templates. */
const words = new Intl.Segmenter('zh', { granularity: 'word' })
export const IM_WORDS = 100
export const NOTE_WORDS = 30
/** Character limit of one IM reply on a Source that splits a long reply into messages itself (QQ), where word segmentation says nothing about what the platform holds. */
export const IM_CHAR_MAX = 4_000
/**
 * Widest text a tool field accepts at all, five QQ-sized replies. A field's channel decides the real limit, and the tool
 * checks it when it runs so the refusal names that channel's limit; this only refuses absurd input.
 */
export const IM_TEXT_MAX = 20_000
/** Counts word-like segments across Chinese, English, and mixed text, ignoring punctuation. */
export function wordCount(text: string): number {
  let count = 0
  for (const segment of words.segment(text)) if (segment.isWordLike) count++
  return count
}
/** What an IM message is held to: words on most channels, and characters on QQ, whose Source chunks a long reply into messages. */
export type ImLimit = { words: number } | { chars: number }
/** The limit an IM message is held to on `source`: characters on QQ, which chunks long replies itself, and `IM_WORDS` elsewhere (also when the source is unknown). */
export function imLimitOf(source: string | undefined): ImLimit {
  return source === 'qq' ? { chars: IM_CHAR_MAX } : { words: IM_WORDS }
}
/** Validates an outgoing IM text against its channel's limit and returns it; link labels and URLs count toward the limit either way. */
export function checkImText(text: string, source: string | undefined): string {
  const limit = imLimitOf(source)
  if ('chars' in limit) {
    if (text.length > limit.chars) throw new Error(`IM message has ${text.length} characters; maximum is ${limit.chars}.`)
    return text
  }
  const count = wordCount(text)
  if (count > limit.words) throw new Error(`IM message has ${count} words; maximum is ${limit.words}. Rewrite as a short high-level update. Do not split it into multiple messages.`)
  return text
}
/** Validates that an outgoing IM Markdown message does not exceed `IM_WORDS` (link labels and URLs both count toward the limit). */
export function checkedImText(text: string): string {
  return checkImText(text, undefined)
}
export const fill = (template: string, values: Record<string, string>): string => template.replace(/\{(\w+)\}/g, (_, name: string) => values[name] ?? '')
/** Case-insensitive comparison for GitHub logins and repository names. */
export const sameName = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase()
export const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
