/** Shared tool primitives and schemas for the main and executor Sessions. */
import { z } from 'zod'
import { IM_TEXT_MAX, checkImText, imLimitOf, wordCount } from '../../infra/text.ts'
import { resourceGrammar } from '../resources.ts'

export interface Tool<S extends z.ZodType = z.ZodType> {
  name: string
  description: string
  schema: S
  execute: (args: z.infer<S>, signal: AbortSignal) => Promise<unknown>
}
export type RegisterTool = <S extends z.ZodType>(name: string, description: string, schema: S, execute: Tool<S>['execute']) => void
export const tool = <S extends z.ZodType>(definition: Tool<S>): Tool => definition as unknown as Tool

/**
 * Human-facing acknowledgement text. The schema refuses only absurd input: the channel it is posted to decides its limit,
 * which `checkAcknowledgement` applies when the tool runs.
 */
export const AcknowledgementSchema = z.string().trim().min(1)
  .refine(text => text.length <= IM_TEXT_MAX, `An acknowledgement has at most ${IM_TEXT_MAX} characters.`)
/**
 * Refuses an acknowledgement longer than the channel that posts it allows: `IM_CHAR_MAX` characters on QQ, whose Source
 * chunks a long reply into messages itself, and `IM_WORDS` words elsewhere (also when the channel is unknown).
 */
export function checkAcknowledgement(text: string, source: string | undefined): string {
  const limit = imLimitOf(source)
  if ('chars' in limit) return checkImText(text, source)
  if (wordCount(text) > limit.words) throw new Error(`An acknowledgement has at most ${limit.words} words (Chinese uses word segmentation); write one short sentence.`)
  return text
}
/**
 * Builds the `orchestrator_read` tool, scoping allowed resource patterns to the main Session or to an
 * Executor Session (which may read only its own ticket and messages that reached it).
 */
export function readTool(description: string, executor: boolean,
  read: (resource: string, offset: number, limit: number | undefined, signal: AbortSignal) => Promise<unknown>): Tool {
  return tool({
    name: 'orchestrator_read',
    description,
    schema: z.object({
      resource: z.string().min(1).describe(`The resource, one of: ${resourceGrammar(executor)}.`),
      offset: z.number().int().min(0).default(0).describe('Copy next_offset from the previous page; it counts characters of a text and items of a list.'),
      limit: z.number().int().min(1).max(8000).optional()
        .describe('Characters of a text, 4000 by default and 8000 at most, or items of a list, 20 by default and 50 at most.'),
    }).strict(),
    execute: async (args, signal) => read(args.resource, args.offset, args.limit, signal),
  })
}
