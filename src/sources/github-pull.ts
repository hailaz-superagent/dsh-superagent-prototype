/** Pull request binding, lifecycle observation, and terminal IM notification helpers. */
import { z } from 'zod'
import { key, liveTicket, type Follow, type OutboundMessage, type ThreadFact, type Ticket } from '../core/index.ts'
import type { Deployment } from '../deployment.ts'
import { sameName } from '../infra/text.ts'
import type { SourceContext } from './host.ts'
import { githubPage, githubThreadId, githubThreadTarget, SOURCE, UserSchema } from './github-trigger.ts'

const PullSchema = z.looseObject({
  title: z.string().optional(), state: z.string(), html_url: z.string(), user: UserSchema,
  body: z.string().nullish(), created_at: z.string().optional(),
  merged: z.boolean().optional(), merged_at: z.string().nullish(), closed_at: z.string().nullish(), auto_merge: z.unknown().optional(),
  head: z.looseObject({ sha: z.string(), ref: z.string(), repo: z.looseObject({ full_name: z.string() }).nullish() }),
})
export type Pull = z.infer<typeof PullSchema> & { number: number; repository: string }
export const readPull = async (ctx: SourceContext, repository: string, number: number, signal?: AbortSignal): Promise<Pull> =>
  ({ ...await ctx.commands.withRepository(repository).withSignal(signal).api(PullSchema, `pulls/${number}`), number, repository })
/** A followed PR Thread as its repository and number; the primary repository owns unqualified legacy Thread keys. */
export interface PullRefInfo { repository: string; number: number }
export const pullsOf = (ticket: Pick<Ticket, 'follows'>, primary: string, open = false): PullRefInfo[] =>
  (ticket.follows ?? []).filter(item => !open || !item.closed)
    .flatMap(item => { const target = githubThreadTarget(item.thread, primary); return target ? [target] : [] })
export const pullOf = (ticket: Pick<Ticket, 'follows'>, primary = ''): PullRefInfo | undefined =>
  pullsOf(ticket, primary, true).at(-1) ?? pullsOf(ticket, primary).at(-1)
/** The repository a ticket's work belongs to: its GitHub origin's repository when watched, otherwise the primary one. */
export function repositoryOfTicket(ctx: Pick<SourceContext, 'deployment' | 'triggers'>, ticket: Pick<Ticket, 'origin'>): string {
  const repository = ctx.triggers.get(ticket.origin.triggerId)?.meta.repository
  const watched = ctx.deployment.repositories ?? [ctx.deployment.repository]
  return typeof repository === 'string' && watched.some(name => sameName(name, repository)) ? repository : ctx.deployment.repository
}
/** True when the PR was opened by the agent account from a branch in one of the watched repositories (not a fork). */
export const agentPull = (pr: { user: { login: string }; head?: { repo?: { full_name: string } | null } | null },
  deployment: Pick<Deployment, 'github' | 'repository'> & Partial<Pick<Deployment, 'repositories'>>): boolean =>
  sameName(pr.user.login, deployment.github.login)
  && (deployment.repositories ?? [deployment.repository]).some(repository => sameName(pr.head?.repo?.full_name ?? '', repository))
/** True when a branch belongs to the ticket: its last path segment is the ticket's short name, such as `agent/<name>`. */
export const ticketBranch = (ticket: Pick<Ticket, 'execution'>, ref: string): boolean =>
  !!ticket.execution?.name && ref.split('/').at(-1) === ticket.execution.name
const AUTO_MERGE_ON: ThreadFact = { label: { zh: '自动合并', en: 'Auto-merge' }, value: { zh: '已开启', en: 'on' } }
const pullThread = (repository: string, primary: string, number: number): string =>
  `${SOURCE}:${githubThreadId(repository, number, primary)}`

/**
 * Validates and binds an open PR to a ticket when the PR is either the ticket's origin PR or an agent-authored PR on the ticket's branch, enforcing that one PR binds to at most one open ticket.
 * Returns an error message when binding is rejected, or undefined when the PR is bound or when the PR is not open (which is not an error).
 */
export function claimPull(ctx: SourceContext, ticketId: string, pr: Pull): string | undefined {
  const ticket = ctx.tickets.get(ticketId)
  if (!ticket || !liveTicket(ticket)) return 'Ticket ended because its PR was closed'
  const primary = ctx.deployment.repository
  const source = ctx.triggers.get(ticket.origin.triggerId)
  const started = source?.source === SOURCE && source.meta.isPr === true && source.meta.number === pr.number
    && sameName(String(source.meta.repository ?? primary), pr.repository)
  const opened = agentPull(pr, ctx.deployment) && ticketBranch(ticket, pr.head.ref)
  if (!started && !opened) {
    const { login } = ctx.deployment.github
    return `PR does not belong to this ticket: use the source PR or a PR by ${login} from a branch whose last path segment is DSH_SUPERAGENT_NAME in a watched repository; omit pr_number when no PR exists`
  }
  const owner = ctx.tickets.open().find(item => pullsOf(item, primary, true)
    .some(ref => sameName(ref.repository, pr.repository) && ref.number === pr.number))
  if (owner && owner.id !== ticketId) return 'PR already belongs to another active ticket'
  const follow = ticket.follows?.find(item => item.thread === pullThread(pr.repository, primary, pr.number))
  if (pr.state === 'open' && (!follow || follow.closed || (opened && !follow.own))) bind(ctx, ticketId, pr, opened)
  return undefined
}
/**
 * Reconciles a polled PR's open/merged/closed state and auto-merge fact with any bound or branch-matching ticket.
 * An open agent PR auto-binds to the single open ticket on its branch unless that ticket already follows another open PR
 * (which only the Executor's report changes).
 * @returns whether the PR has ended.
 */
export async function observePull(ctx: SourceContext, pr: Pull): Promise<boolean> {
  const primary = ctx.deployment.repository
  const thread = pullThread(pr.repository, primary, pr.number)
  const ended = pr.state === 'closed' || !!pr.merged
  if (ended) closePull(ctx, pr)
  else {
    const candidates = agentPull(pr, ctx.deployment) ? ctx.tickets.open().filter(ticket => ticketBranch(ticket, pr.head.ref)) : []
    const ticket = candidates.length === 1 ? candidates[0]! : undefined
    // A PR the ticket followed until it closed, and that is open again, is followed again.
    const reopened = ticket?.follows?.some(item => item.thread === thread && item.closed)
    const only = pullsOf(ticket ?? { follows: [] }, primary, true)
      .every(ref => sameName(ref.repository, pr.repository) && ref.number === pr.number)
    if (ticket && (reopened || only)) claimPull(ctx, ticket.id, pr)
  }
  ctx.threads.describe(thread, { facts: { autoMerge: !ended && pr.auto_merge != null ? AUTO_MERGE_ON : null } })
  return ended
}
function bind(ctx: SourceContext, ticketId: string, pr: Pull, own: boolean): void {
  const primary = ctx.deployment.repository
  ctx.atomic(() => {
    ctx.tickets.bindThread(ticketId, { source: SOURCE, id: githubThreadId(pr.repository, pr.number, primary) }, own)
    ctx.threads.patch(pullThread(pr.repository, primary, pr.number),
      { repository: pr.repository, number: pr.number, isPr: true, url: pr.html_url, prAuthor: pr.user.login })
  })
}
/**
 * Reports a merged or closed PR once to the open tickets that follow it, whose end the core decides.
 * Their subscription to the PR stays so a later human comment there resumes the ticket.
 */
function closePull(ctx: SourceContext, pr: Pull): void {
  const primary = ctx.deployment.repository
  if (!ctx.tickets.open().some(ticket => pullsOf(ticket, primary, true)
    .some(ref => sameName(ref.repository, pr.repository) && ref.number === pr.number))) return
  const at = pr.merged_at ?? pr.closed_at ?? new Date().toISOString()
  ctx.tickets.threadClosed({ source: SOURCE, id: githubThreadId(pr.repository, pr.number, primary) }, pr.merged ? 'merged' : 'closed', at)
}
interface ClosedPull extends PullRefInfo { closed: NonNullable<Follow['closed']> }
/**
 * Builds idempotent outbound notices for IM conversations when a ticket ends with its PR (selecting the last-closed PR it
 * opened, else the last one it followed). The notice language follows the ticket's source request: Chinese when it contains
 * Han characters and no kana, otherwise English.
 */
export function pullEndNotices(ticket: Ticket, request: string, primary: string): OutboundMessage[] {
  const outcome = ticket.ended?.outcome
  const follows = (ticket.follows ?? []).filter(item => item.closed).flatMap(item => {
    const target = githubThreadTarget(item.thread, primary)
    return target ? [{ ...target, closed: item.closed! }] : []
  })
  const latest = (items: ClosedPull[]) => items.sort((a, b) => b.closed.at.localeCompare(a.closed.at))[0]
  const follow = latest(follows.filter(item => (ticket.follows ?? []).find(follow => follow.thread === pullThread(item.repository, primary, item.number))?.own))
    ?? latest(follows)
  if ((outcome !== 'merged' && outcome !== 'closed') || !follow) return []
  const { repository, number } = follow
  const url = githubPage(repository, number, true)
  const chinese = /\p{Script=Han}/u.test(request) && !/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(request)
  const text = chinese
    ? outcome === 'merged' ? `[PR #${number}](${url}) 已合并。` : `[PR #${number}](${url}) 已关闭，未合并。`
    : outcome === 'merged' ? `[PR #${number}](${url}) has merged.` : `[PR #${number}](${url}) was closed without merging.`
  // GitHub timelines and linked issues already show the merge or closure, so GitHub channels are skipped.
  return ticket.channels.filter(channel => channel.source !== SOURCE).map(channel => ({
    id: sameName(repository, primary) ? key('pr-terminal', String(number), channel.source, JSON.stringify(channel.address), outcome)
      : key('pr-terminal', repository, String(number), channel.source, JSON.stringify(channel.address), outcome),
    channel, text, kind: 'notice', ticketId: ticket.id }))
}
