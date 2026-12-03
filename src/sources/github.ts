/** GitHub source kind definition, notification and repository polling loops, and Cordis plugin entry. */
import type { Context } from '@deepseek-ai/cordis'
import { key, type Thread } from '../core/index.ts'
import { sameName } from '../infra/text.ts'
import { GithubAccountsSchema, repositoriesOf } from '../deployment.ts'
import { CliError, validItems, type Tally } from '../infra/commands.ts'
import { ciCounts, ciFact, ciFailures, ciSummary, githubThreadContext, pullChecks } from './github-read.ts'
import { branchCiTrigger, ciTrigger, commentTrigger, CommentSchema, githubAddressIn, githubCiThread, githubThreadId, githubThreadTarget,
  issueTrigger, IssueSchema, pullTrigger, SOURCE } from './github-trigger.ts'
import { githubLink, sendGithub } from './github-channel.ts'
import type { GithubComment, PullRef } from './github-trigger.ts'
import { observePull, pullsOf, readPull, type Pull } from './github-pull.ts'
import { health, sourceContext, type Health, type SourceContext } from './host.ts'
import { KV } from '../kv.ts'
import { cursorAt, pause, POLL_HORIZON_MS, pollThreads as pollEach } from './poll.ts'
import type { Localized, SourceKind } from './kind.ts'
import { z } from 'zod'

export { commentTrigger, type GithubComment } from './github-trigger.ts'
/** A notification of the agent account; `subject.url` is the API address of its Issue or PR. */
const NotificationSchema = z.looseObject({
  repository: z.looseObject({ full_name: z.string() }), subject: z.looseObject({ url: z.string().nullish() }),
})

const GithubConfigSchema = GithubAccountsSchema.extend({ pollSeconds: z.number().int().min(60).max(3600).default(60),
  failuresBeforeError: z.number().int().min(1).max(20).default(3),
  observeIssues: z.boolean().default(false), observePulls: z.boolean().default(false), observeComments: z.boolean().default(false),
  observeMentions: z.boolean().default(false),
  observeCi: z.boolean().default(false) }).strict()
export type GithubConfig = z.infer<typeof GithubConfigSchema>
const OBSERVED = { issues: 'observeIssues', pulls: 'observePulls', comments: 'observeComments', ci: 'observeCi' } as const
type Scope = keyof typeof OBSERVED
function scopeOf(meta: Record<string, unknown>): Scope | undefined {
  if (meta.ci === true) return typeof meta.branch === 'string' ? 'ci' : undefined
  if (meta.kind === 'issue') return 'issues'
  if (meta.kind === 'pull') return 'pulls'
  return meta.kind === 'conversation' || meta.kind === 'inline' || meta.kind === 'review' ? 'comments' : undefined
}
export const githubKind: SourceKind<GithubConfig> = {
  kind: SOURCE,
  title: { zh: 'GitHub', en: 'GitHub' },
  description: { zh: '智能体的 GitHub 账号；接收监听的各个仓库里发给它的通知、已订阅 Issue 与 PR 的讨论、CI 状态变化和 PR 合并关闭。只有读权限的仓库不做仓库级接收。', en: 'The agent\'s GitHub accounts; receives notifications to it in each watched repository, discussion on subscribed Issues and PRs, CI changes, and PR merge or close. A repository it can only read is not observed repository-wide.' },
  schema: GithubConfigSchema,
  fields: [
    { key: 'repositories', type: 'rows', editable: true, label: { zh: '监听的仓库', en: 'Repositories' },
      hint: { zh: '每行一个仓库，写作 owner/name。第一个是主仓库，旧工单的线程都归属它。保存时检查智能体账号能否读取每个仓库；能推送的仓库接收通知、仓库级讨论和 CI，只有读权限的仓库只接收发给它的通知和已订阅线程的后续，也不会在那里建分支或开 PR。之后重启 dsh-superagent。', en: 'One repository per row, written owner/name. The first is the primary repository, which owns Threads from before this setting named several. Saving checks that the agent account can read each one; repositories it can push to receive notifications, repository-wide discussion and CI, while read-only ones receive only notifications addressed to the agent and follow-ups on subscribed Threads, and never get branches or pull requests. dsh-superagent then restarts.' },
      columns: [{ key: 'name', type: 'text', label: { zh: '仓库', en: 'Repository' }, pattern: '[A-Za-z0-9_.\\-]+/[A-Za-z0-9_.\\-]+' }] },
    { key: 'cli', type: 'text', label: { zh: '智能体的 GitHub CLI', en: 'Agent GitHub CLI' },
      hint: { zh: '命令名或绝对路径，通常是用 GH_CONFIG_DIR 登录智能体账号的 gh 包装脚本。智能体以它登录的账号行事，执行器以 gh 调用它。保存时检查它登录的账号能否读取仓库，然后重启 dsh-superagent。', en: 'A command name or absolute path, usually a gh wrapper signed in to the agent account through GH_CONFIG_DIR. The agent acts as the account it is signed in to, and the Executor calls it as gh. Saving checks that this account can read the repositories, then restarts dsh-superagent.' } },
    { key: 'pollSeconds', type: 'number', advanced: true, min: 60, max: 3600, label: { zh: '轮询间隔 / 秒', en: 'Polling interval / seconds' }, hint: { zh: 'GitHub 要求更长间隔时以 GitHub 为准。', en: 'A longer interval requested by GitHub wins.' } },
    { key: 'failuresBeforeError', type: 'number', advanced: true, min: 1, max: 20, label: { zh: '连续失败几次后报告异常', en: 'Failed polls before reporting an error' }, hint: { zh: '单次网络中断会在下一次轮询时自动重试，不必报告。', en: 'A single network interruption is retried on the next poll and need not be reported.' } },
    { key: 'observeIssues', type: 'switch', label: { zh: '接收仓库里的新 Issue', en: 'Receive new Issues in the repository' },
      hint: { zh: '打开后，没有 @ 智能体的新 Issue 也会收到，由策略的接收表决定是否成为候选。从打开的时候开始，不读以前的。', en: 'New Issues that do not mention the agent are received too, and the Policy\'s admission table decides whether they become candidates. Starts when switched on; earlier ones are not read.' } },
    { key: 'observePulls', type: 'switch', label: { zh: '接收仓库里的新 PR', en: 'Receive new pull requests in the repository' },
      hint: { zh: '打开后，没有 @ 智能体的新 PR 也会收到，由策略的接收表决定是否成为候选。', en: 'New pull requests that do not mention the agent are received too, and the Policy\'s admission table decides whether they become candidates.' } },
    { key: 'observeComments', type: 'switch', label: { zh: '接收仓库里的评论', en: 'Receive comments in the repository' },
      hint: { zh: '打开后，Issue 和 PR 上没有 @ 智能体的评论和代码评论也会收到，由策略的接收表决定是否成为候选。只收 @ 的评论时改开下一项。', en: 'Comments and review comments on Issues and PRs that do not mention the agent are received too, and the Policy\'s admission table decides whether they become candidates. To receive only mentions, use the next switch instead.' } },
    { key: 'observeMentions', type: 'switch', label: { zh: '只接收 @ 智能体的评论', en: 'Receive only comments that mention the agent' },
      hint: { zh: '不打开“接收仓库里的评论”时，用它只接收 @ 智能体的评论；GitHub 通知不可靠时也能收到。打开上一项接收全部评论时不需要它。', en: 'With "Receive comments in the repository" off, receive only comments that mention the agent, even when GitHub notifications are unreliable. Not needed when receiving all comments.' } },
    { key: 'observeCi', type: 'switch', label: { zh: '接收默认分支的 CI', en: 'Receive the default branch\'s CI' },
      hint: { zh: '打开后，默认分支的 CI 失败和恢复会收到，由策略的接收表决定是否成为候选。', en: 'Failures of the default branch\'s CI, and its recovery, are received, and the Policy\'s admission table decides whether they become candidates.' } }],
  // What the Source observes across the repository it receives in full; elsewhere, only what addresses the agent.
  scope: ({ meta }, config) => {
    const row = scopeOf(meta)
    return { listened: true, observed: row !== undefined && config[OBSERVED[row]], ...row ? { row } : {} }
  },
  health: ['github'],
  channel: { send: sendGithub, link: githubLink },
  threadContext: githubThreadContext,
  // `#12` or `12` names the primary repository's Thread 12; a GitHub URL also names its repository's qualified Thread.
  find: query => {
    const url = /github\.com\/([^/]+\/[^/]+)\/(?:pull|issues)\/(\d+)/.exec(query)
    const number = /^#?(\d+)$/.exec(query.trim())?.[1] ?? url?.[2]
    const threads = number ? [`${SOURCE}:${number}`] : []
    return { threads: url ? [...threads, `${SOURCE}:${url[1]}#${url[2]}`] : threads, terms: [] }
  },
  policy: {
    schema: z.object({ allowed: z.array(z.object({ id: z.string().regex(/^[A-Za-z0-9-]+$/) }).strict()).default([]),
      bots: z.array(z.object({ id: z.string().regex(/^[A-Za-z0-9-]+(\[bot\])?$/) }).strict()).optional() }).strict(),
    fields: [{ key: 'allowed', type: 'rows', label: { zh: '能发起工作的 GitHub 账号', en: 'GitHub accounts that may originate work' },
      columns: [{ key: 'id', type: 'text', label: { zh: '账号', en: 'Account' }, pattern: '[A-Za-z0-9\\-]+' }] },
    { key: 'bots', type: 'rows', label: { zh: '评论可以成为候选的机器人', en: 'Bots whose comments may become candidates' },
      hint: { zh: '名单里的机器人账号（例如 dependabot[bot]）的评论在来源收到时成为推断的候选，交给评估：评论 @ 了智能体，或者打开了“接收仓库里的评论”。它们不能发起明确的请求，也不能停止工单；其他机器人的评论不接收。', en: 'A comment of a bot account on this list, such as dependabot[bot], becomes an inferred candidate for an assessment when the Source receives it: when it mentions the agent, or with Receive comments in the repository on. Such a comment never makes an explicit request or stops a ticket; other bots\' comments are not admitted.' },
      columns: [{ key: 'id', type: 'text', label: { zh: '账号', en: 'Account' }, pattern: '[A-Za-z0-9\\-]+(\\[bot\\])?' }] }],
    explicit: { zh: '名单里的账号在 Issue 或评论里 @ 智能体的账号。', en: 'An account on the list mentions the agent\'s account in an Issue or a comment.' },
    rows(stored) {
      const config = GithubConfigSchema.partial().parse(stored)
      const note = (observed: boolean | undefined) => observed ? { zh: '全部', en: 'All' } : { zh: '仅 @', en: '@ only' }
      const row = (id: Scope, label: { zh: string; en: string }) => ({ id, label, note: note(config[OBSERVED[id]]),
        cells: { listedUnaddressed: !!config[OBSERVED[id]], unlistedAddressed: true, unlistedUnaddressed: !!config[OBSERVED[id]] } })
      return [row('issues', { zh: '新 Issue', en: 'New Issues' }), row('pulls', { zh: '新 PR', en: 'New pull requests' }),
        row('comments', { zh: '评论', en: 'Comments' }),
        // CI has no sender, so only the cell of a sender off the list who does not address the agent applies.
        { id: 'ci', label: { zh: '默认分支的 CI', en: 'Default branch CI' }, note: config.observeCi ? { zh: '接收', en: 'Received' } : { zh: '不接收', en: 'Not received' },
          cells: { listedUnaddressed: false, unlistedAddressed: false, unlistedUnaddressed: !!config.observeCi } }]
    },
  },
  environment: {
    variables: [
      { key: 'DSH_SUPERAGENT_GITHUB_REPOSITORY', description: { zh: '接下工单的仓库，owner/name；工单不是从 GitHub 来的时是主仓库。智能体在这里开的 PR，分支最后一段是 DSH_SUPERAGENT_NAME 时（例如 agent/$DSH_SUPERAGENT_NAME）会关联到工单', en: 'The repository the ticket works in, as owner/name; the primary repository when the ticket did not come from GitHub. A PR the agent opens there from a branch whose last path segment is DSH_SUPERAGENT_NAME (for example agent/$DSH_SUPERAGENT_NAME) binds to the ticket' } },
      { key: 'DSH_SUPERAGENT_GITHUB_ACCOUNT', description: { zh: '智能体的 GitHub 账号；gh 以它登录，除自动合并外的 GitHub 操作都用 gh，不用其他账号或凭据', en: 'The agent\'s GitHub account. gh is signed in to it; use gh for every GitHub operation except auto-merge, and never another account or credential' } },
      { key: 'DSH_SUPERAGENT_GITHUB_COMMIT_EMAIL', description: { zh: '智能体账号的提交邮箱。这里的 git 没有身份：按提示词写明的作者提交，没有写明时用智能体账号和这个邮箱', en: 'Commit email of the agent\'s account. git has no identity here: commit as the author these instructions name, or as the agent\'s account with this email when they name none' } },
      { key: 'DSH_SUPERAGENT_GITHUB_NUMBER', description: { zh: '接下工单的 Issue 或 PR 编号；工单不是从 GitHub 来的时为空', en: 'Number of the Issue or PR that started the ticket; empty when the ticket did not start on GitHub' } },
      { key: 'DSH_SUPERAGENT_GITHUB_PR_HEAD', description: { zh: '接下工单的 PR 的 head 引用 refs/pull/<编号>/head；不是 PR 时为空', en: 'Head ref refs/pull/<number>/head of the PR that started the ticket; empty when it was not a PR' } },
      { key: 'DSH_SUPERAGENT_GITHUB_READONLY', description: { zh: '为 1 时这个工单的仓库只读：智能体账号没有推送权限，只读取、分析并用评论回复，不要推分支、开 PR 或提交 review；请求需要改代码时如实报告做不了', en: 'When 1, the ticket repository is read-only: the agent account cannot push there, so read, analyse and reply in comments only; do not push branches, open pull requests or submit reviews, and report honestly when a requested code change is impossible' } },
    ],
    values: ({ deployment, trigger }) => {
      const number = trigger?.threads[0]?.source === SOURCE ? Number(trigger.meta.number) || 0 : 0
      const origin = typeof trigger?.meta.repository === 'string' ? trigger.meta.repository : ''
      const repository = sameName(origin, deployment.repository) || (deployment.repositories ?? []).some(name => sameName(name, origin))
        ? origin : deployment.repository
      const readOnly = (deployment.readOnlyRepositories ?? []).some(name => sameName(name, repository))
      return { DSH_SUPERAGENT_GITHUB_REPOSITORY: repository, DSH_SUPERAGENT_GITHUB_ACCOUNT: deployment.github.login, DSH_SUPERAGENT_GITHUB_COMMIT_EMAIL: deployment.github.noreply, DSH_SUPERAGENT_GITHUB_NUMBER: number ? String(number) : '',
        DSH_SUPERAGENT_GITHUB_PR_HEAD: number && trigger?.meta.isPr === true ? `refs/pull/${number}/head` : '', DSH_SUPERAGENT_GITHUB_READONLY: readOnly ? '1' : '' }
    },
  },
  // A configuration saved before the panel used rows still shows its repositories; rows win once present.
  displayConfig: config => ({ ...config, repositories: config.repositories ?? repositoriesOf(config.repository).map(name => ({ name })) }),
  facts: (deployment): Record<string, Localized | string> => deployment ? {
    cli: { zh: `当前账号 @${deployment.github.login}`, en: `Current account @${deployment.github.login}` },
    repository: { zh: `已监听 ${(deployment.repositories ?? [deployment.repository]).length} 个仓库${deployment.readOnlyRepositories?.length ? `（${deployment.readOnlyRepositories.length} 个只读）` : ''}`, en: `Watching ${(deployment.repositories ?? [deployment.repository]).length} repositories${deployment.readOnlyRepositories?.length ? ` (${deployment.readOnlyRepositories.length} read-only)` : ''}` },
  } : {},
}
export const name = 'dsh-superagent-github'
export const inject = ['orchestrator']
export function apply(ctx: Context): void {
  ctx.effect(() => ctx.orchestrator.sources.register(githubKind), 'github: source kind')
  ctx.effect(() => {
    const source = sourceContext(ctx.orchestrator, githubKind)
    const controller = new AbortController()
    // Unhandled rejections terminate the DSH process, so a failure escaping the polling loop is reported as source health instead.
    const running = watch(source, controller.signal)
      .catch((error: unknown) => { source.report('github', { state: 'error', detail: String(error) }) })
    return async () => { controller.abort(); await running }
  })
}
/** Returns an error health once `failures` consecutive polls fail, or undefined so a single network interruption stays quiet. */
export function pollFailure(failures: number, threshold: number, error: unknown): Health | undefined {
  return failures >= threshold ? health('error', 'pollFailures', { count: String(failures), error: String(error) }) : undefined
}
async function watch(ctx: SourceContext, signal: AbortSignal): Promise<void> {
  let interval = 60
  let failures = 0
  await ctx.ready
  // Setup restarts dsh-superagent once it resolves the accounts; until then nothing is polled.
  if (!ctx.configured()) { ctx.report('github', health('paused', 'setupPending')); return }
  while (!signal.aborted) {
    const config = ctx.config<GithubConfig>(SOURCE)
    try {
      if (config) interval = await pollRound(ctx, signal)
      else ctx.report('github', health('paused', 'sourceOff'))
      failures = 0
    } catch (error) {
      failures += 1
      const failed = pollFailure(failures, config?.failuresBeforeError ?? 1, error)
      if (!signal.aborted && failed) ctx.report('github', failed)
    }
    await pause(Math.max(interval, ctx.config<GithubConfig>(SOURCE)?.pollSeconds ?? 60) * 1000, signal)
  }
}
interface Round {
  started: string; signal?: AbortSignal | undefined
  pulls: Map<string, Promise<Pull>>; read: Set<string>; failures: string[]; dropped: string[]; abandoned: string[]
  tally: Tally
}
const newRound = (signal?: AbortSignal): Round => ({ started: new Date().toISOString(), signal, pulls: new Map(), read: new Set(),
  failures: [], dropped: [], abandoned: [], tally: { skipped: 0 } })
const stopped = (ctx: SourceContext, round: Round): boolean => !!round.signal?.aborted || !ctx.config(SOURCE)
export interface Retry { since: string; pr: boolean; repository?: string; failedAt?: string; attempts?: number }
const RETRY_WINDOW_MS = 24 * 3600_000
/** True when GitHub returns HTTP 410 (Gone); HTTP 404 is retried because it can indicate revoked access to a private repository. */
const deleted = (error: unknown): boolean => error instanceof CliError && error.code === 410
const watched = (ctx: SourceContext): readonly string[] => ctx.deployment.repositories ?? [ctx.deployment.repository]
/** True when the agent account can only read `repository`; such a repository is watched for notifications only. */
const readOnly = (ctx: SourceContext, repository: string): boolean =>
  (ctx.deployment.readOnlyRepositories ?? []).some(name => sameName(name, repository))
/** The KV name part that distinguishes a repository: empty for the primary, whose keys legacy records already use. */
const repositoryPart = (ctx: SourceContext, repository: string): string => sameName(repository, ctx.deployment.repository) ? '' : repository
const partKey = (part: string, name: string): string => part ? `${part}:${name}` : name
/** One Issue/PR within a repository, for caches and cursors; the primary keeps its legacy bare number. */
const cursorPart = (ctx: SourceContext, repository: string, number: number): string =>
  sameName(repository, ctx.deployment.repository) ? String(number) : `${repository}#${number}`
const pullPart = (repository: string, number: number): string => `${repository}#${number}`
const threadOf = (ctx: SourceContext, repository: string, number: number): string =>
  `${SOURCE}:${githubThreadId(repository, number, ctx.deployment.repository)}`
const ciThreadOf = (ctx: SourceContext, repository: string, branch: string): string =>
  `${SOURCE}:${githubCiThread(repository, branch, ctx.deployment.repository).id}`
const commandsOf = (ctx: SourceContext, repository: string, signal?: AbortSignal) =>
  ctx.commands.withRepository(repository).withSignal(signal)
const label = (ctx: SourceContext, repository: string, number: number): string =>
  sameName(repository, ctx.deployment.repository) ? `#${number}` : `${repository}#${number}`
/** Records a failed read on the Thread and in the round; deleted (410) or abandoned (24h+) threads do not fail the round. */
function failed(ctx: SourceContext, round: Round, repository: string, number: number, error: unknown, abandoned = false): void {
  const name = label(ctx, repository, number)
  if (deleted(error)) round.dropped.push(name)
  else if (abandoned) round.abandoned.push(name)
  else round.failures.push(`${name}: ${String(error)}`)
  ctx.threads.patch(threadOf(ctx, repository, number), { pollError: String(error) })
}
function included(raw: string): { headers: string; body: string } {
  const split = raw.search(/\r?\n\r?\n/)
  if (split < 0) throw new Error('GitHub returned no HTTP headers')
  return { headers: raw.slice(0, split), body: raw.slice(split).trim() }
}
const ListedSchema = CommentSchema.extend({ issue_url: z.string().nullish(), pull_request_url: z.string().nullish() })
/** Repository-wide event streams; GitHub's `/issues` endpoint includes PRs, and `/issues/comments` covers issue and PR conversation comments (excluding inline review comments). */
const STREAMS = [
  { id: 'issues', observed: (config: GithubConfig) => config.observeIssues || config.observePulls, path: 'issues?state=all' },
  // Comments are always polled: switching all-comment observation off still receives comments that mention the agent,
  // because GitHub notifications do not reliably cover a repository the account does not watch.
  { id: 'comments', observed: (config: GithubConfig) => config.observeComments || config.observeMentions, path: 'issues/comments?' },
  { id: 'review-comments', observed: (config: GithubConfig) => config.observeComments || config.observeMentions, path: 'pulls/comments?' },
] as const
/** Polls each watched repository's event streams (new Issues/PRs, comments, default-branch CI); each stream reads from when it was switched on, resets when switched off, and fails independently. */
async function pollRepository(ctx: SourceContext, round: Round): Promise<void> {
  const config = ctx.config<GithubConfig>(SOURCE)
  if (!config) return
  for (const repository of watched(ctx)) {
    // A read-only repository has no push access: its notifications still arrive, but repository-wide streams and CI are not read.
    if (readOnly(ctx, repository)) continue
    for (const stream of STREAMS) {
      if (stopped(ctx, round)) return
      const name = KV.github.stream(partKey(repositoryPart(ctx, repository), stream.id))
      if (!stream.observed(config)) { ctx.state.set(name, undefined); continue }
      try { await readStream(ctx, round, repository, stream.id, stream.path, config) }
      catch (error) { if (!stopped(ctx, round)) round.failures.push(`${repository} ${stream.id}: ${String(error)}`) }
    }
    // When CI observation is turned off, clear the failure baseline but preserve the revision counter so future triggers have unique IDs.
    const ciName = KV.github.branchCi(repositoryPart(ctx, repository))
    if (!config.observeCi) {
      const seen = ctx.state.get(ciName)
      ctx.state.set(ciName, seen && { revision: seen.revision })
      continue
    }
    try { await pollBranchCi(ctx, round, repository) }
    catch (error) { if (!stopped(ctx, round)) round.failures.push(`${repository} default branch CI: ${String(error)}`) }
  }
}
/**
 * Polls one repository's event stream (oldest first) since its cursor and steps the cursor to five seconds before the
 * newest item (`cursorAt`), relying on Trigger ID deduplication so repeated messages are no-ops. While the cursor stays
 * unchanged (including when clamped to the hourly horizon), sending the last page's ETag makes an unchanged list return
 * HTTP 304 and cost no rate limit. Items from before their kind was switched on or beyond the horizon are ignored.
 */
async function readStream(ctx: SourceContext, round: Round, repository: string, id: string, path: string, config: GithubConfig): Promise<void> {
  const name = KV.github.stream(partKey(repositoryPart(ctx, repository), id))
  const stored = ctx.state.get(name)
  const kinds = id === 'issues' ? [...config.observeIssues ? ['issues'] : [], ...config.observePulls ? ['pulls'] : []] : ['comments']
  const before = typeof stored?.started === 'object' ? stored.started : {}
  const started: Record<string, string> = Object.fromEntries(kinds.map(kind => [kind, before[kind] ?? round.started]))
  const horizon = Math.floor((Date.parse(round.started) - POLL_HORIZON_MS) / 3_600_000) * 3_600_000
  const since = new Date(Math.max(Date.parse(stored?.since ?? round.started), horizon)).toISOString()
  const conditional = stored?.etag && stored.since === since ? ['-H', `If-None-Match: ${stored.etag}`] : []
  let raw: string
  const listed = `${path}&sort=updated&direction=asc&per_page=100&since=${encodeURIComponent(since)}`
  try { raw = await commandsOf(ctx, repository, round.signal).api(listed, '--include', ...conditional) }
  catch (error) {
    if (error instanceof CliError && error.code === 304) return
    throw error
  }
  const { headers, body } = included(raw)
  const items = validItems(ListedSchema, z.array(z.unknown()).parse(JSON.parse(body)), round.tally)
  const { login } = ctx.deployment.github
  const primary = ctx.deployment.repository
  const fresh = (at: string | null | undefined, kind: string) =>
    kind in started && Date.parse(at ?? '') >= Math.max(Date.parse(started[kind]!), horizon)
  for (const item of items) {
    // Stopping mid-stream aborts before advancing the cursor so unread items are retried.
    if (stopped(ctx, round)) throw new Error('The GitHub Source stopped during the poll')
    if (sameName(item.user.login, login)) continue
    if (id === 'issues') {
      const issue = IssueSchema.safeParse(item)
      const pr = issue.success && !!issue.data.pull_request
      if (!issue.success || !fresh(issue.data.created_at, pr ? 'pulls' : 'issues')) continue
      await ctx.receive(pr ? pullTrigger(issue.data, login, repository, primary) : issueTrigger(issue.data, login, repository, primary))
      nameThread(ctx, repository, issue.data.number, issue.data.title)
      continue
    }
    const number = Number(/\/(?:issues|pulls)\/(\d+)$/.exec((id === 'comments' ? item.issue_url : item.pull_request_url) ?? '')?.[1])
    if (!number || !fresh(item.updated_at ?? item.created_at, 'comments')) continue
    const isPr = id === 'review-comments' || /\/pull\//.test(item.html_url ?? '')
    const ref = { repository, number, isPr, ...item.html_url ? { url: item.html_url } : {} }
    const trigger = commentTrigger(item, ref, id === 'comments' ? 'conversation' : 'inline', login, primary)
    if (trigger.text && (config.observeComments || trigger.addressed === 'mention')) await ctx.receive(trigger)
  }
  const newest = Math.max(...items.map(item => Date.parse(item.updated_at ?? '')).filter(Number.isFinite))
  const moved = Number.isFinite(newest) ? cursorAt(new Date(newest).toISOString()) : since
  const next = Date.parse(moved) > Date.parse(since) ? moved : since
  const etag = /^etag:\s*(.+)$/im.exec(headers)?.[1]?.trim()
  // The ETag belongs to this request, which the next round repeats only while the cursor stays unchanged.
  ctx.state.set(name, { since: next, started, ...etag && next === since ? { etag } : {} })
}
/** Polls a repository's default-branch CI checks, emitting a trigger only when the set of failing checks changes after the initial baseline. */
async function pollBranchCi(ctx: SourceContext, round: Round, repository: string): Promise<void> {
  const commands = commandsOf(ctx, repository, round.signal)
  const { default_branch: branch } = await commands.api(z.looseObject({ default_branch: z.string() }), '')
  const head = await commands.api(z.looseObject({ sha: z.string() }), `commits/${encodeURIComponent(branch)}`)
  const snapshot = await pullChecks(commands, head.sha, round.tally)
  const name = KV.github.branchCi(repositoryPart(ctx, repository))
  const previous = ctx.state.get(name)
  // The first observation after switching on or renaming the default branch establishes the baseline.
  const known = previous?.branch === branch ? previous.failures : undefined
  const failures = ciFailures(snapshot)
  const counts = ciCounts(snapshot)
  // Retain previous failures while checks are still running so recovery is reported only once all checks pass.
  const now = failures.length || !counts.running ? failures : known ?? []
  let revision = previous?.revision ?? 0
  if (known && JSON.stringify(now) !== JSON.stringify(known)) {
    revision += 1
    const summary = ciSummary(snapshot, branch, `github/commits/${head.sha}/checks`)
    const url = `https://github.com/${repository}/commit/${head.sha}`
    await ctx.receive(branchCiTrigger(repository, branch, head.sha, revision, summary, url, ctx.deployment.repository))
    ctx.threads.describe(ciThreadOf(ctx, repository, branch), { label: `CI on ${branch}`, facts: { ci: ciFact(counts) } })
  }
  ctx.state.set(name, { branch, failures: now, revision })
}
/**
 * One polling round: notifications for each watched repository, then observed repository streams, then the PRs of open
 * tickets with their CI, then subscribed Threads. Each step and each Issue, PR, or Thread fails independently so all steps
 * run before the round fails. Other read failures (including 404) fail the round toward the error threshold, whereas
 * deleted (410) or abandoned (24h+) threads are recorded only on the thread and in health detail.
 * @returns the polling interval requested by GitHub, in seconds.
 */
export async function pollRound(ctx: SourceContext, signal?: AbortSignal): Promise<number> {
  const round = newRound(signal)
  const notified = await pollNotifications(ctx, round).then(value => ({ value }), (error: unknown) => ({ error }))
  await pollRepository(ctx, round)
  await pollTicketPulls(ctx, signal, round)
  await pollThreads(ctx, signal, round)
  if ('error' in notified) throw notified.error
  const { count, interval } = notified.value
  if (signal?.aborted) return interval
  if (round.failures.length) throw new Error(`${round.failures.length} GitHub reads failed: ${round.failures.slice(0, 3).join('; ')}`)
  const named = (items: string[]) => [...new Set(items)].sort((a, b) => a.localeCompare(b, undefined, { numeric: true })).join(', ')
  const dropped = (round.dropped.length ? `; deleted on GitHub: ${named(round.dropped)}` : '')
    + (round.abandoned.length ? `; dropped after their reads kept failing: ${named(round.abandoned)}` : '')
    + (round.tally.skipped ? `; ${round.tally.skipped} unreadable items skipped` : '')
  ctx.report('github', { state: 'ready', detail: `${count} notifications; next poll ≥ ${interval}s${dropped}`, at: round.started })
  return interval
}
/** Reads each repository's notifications since its cursor and each Issue or PR they name, advancing the cursors atomically with the retry map for failed reads; deleted (410) Issues are dropped once their error is recorded. */
async function pollNotifications(ctx: SourceContext, round: Round): Promise<{ count: number; interval: number }> {
  const { state } = ctx
  const primary = ctx.deployment.repository
  const parts = watched(ctx).map(repository => ({ repository, part: repositoryPart(ctx, repository) }))
  const cursors = new Map(parts.map(({ repository, part }) => [part, state.get(KV.github.since(part)) ?? round.started]))
  for (const { part } of parts) if (state.get(KV.github.since(part)) === undefined) state.set(KV.github.since(part), cursors.get(part)!)
  const retries = { ...state.get(KV.github.retries) }
  // Failed items from the previous round run first, followed by newly notified items in chronological order; each is read once.
  const items = new Map<string, Retry & { repository: string; number: number }>()
  for (const [key, retry] of Object.entries(retries)) {
    const number = Number(key.includes('#') ? key.slice(key.lastIndexOf('#') + 1) : key)
    const repository = typeof retry.repository === 'string' ? retry.repository : primary
    // A retry for a repository no longer watched can never succeed; forget it.
    if (!Number.isFinite(number) || !number || !watched(ctx).some(name => sameName(name, repository))) { delete retries[key]; continue }
    items.set(key, { ...retry, repository, number })
  }
  let count = 0
  let interval = 60
  const read = new Set<string>()
  for (const { repository, part } of parts) {
    const since = cursors.get(part)!
    const path = `notifications?all=true&per_page=50&since=${encodeURIComponent(since)}`
    const commands = commandsOf(ctx, repository, round.signal)
    let notifications: z.infer<typeof NotificationSchema>[]
    try {
      const raw = await commands.api(path, '--include')
      const split = raw.search(/\r?\n\r?\n/)
      if (split < 0) throw new Error('GitHub returned no HTTP headers')
      const headers = raw.slice(0, split)
      const body = raw.slice(split).trim()
      const asked = Number(/x-poll-interval:\s*(\d+)/i.exec(headers)?.[1] ?? 60)
      interval = Math.max(interval, Number.isFinite(asked) ? asked : 60)
      notifications = /rel="next"/.test(headers)
        ? await commands.pages(NotificationSchema, path, round.tally)
        : validItems(NotificationSchema, z.array(z.unknown()).parse(JSON.parse(body)), round.tally)
      read.add(part)
    } catch (error) {
      if (stopped(ctx, round)) return { count, interval }
      // One repository's read failure must not stop the others or advance its own cursor.
      round.failures.push(`${repository} notifications: ${String(error)}`)
      continue
    }
    count += notifications.length
    for (const notification of notifications.reverse()) {
      if (!sameName(notification.repository.full_name, repository)) continue
      const address = githubAddressIn(notification.subject.url ?? '', [repository])
      if (!address || address.discussion) continue
      const { number, pr } = address
      const key = cursorPart(ctx, repository, number)
      if (items.has(key)) continue
      const cursor = state.get(KV.github.cursor(key)) ?? since
      items.set(key, { since: [cursor, since].sort().at(-1)!, pr, repository, number })
    }
  }
  for (const [key, item] of items) {
    if (stopped(ctx, round)) return { count, interval }
    round.read.add(pullPart(item.repository, item.number))
    try {
      await readNotified(ctx, round, item.repository, item.number, item)
      delete retries[key]
    } catch (error) {
      if (stopped(ctx, round)) return { count, interval }
      const retry = { since: item.since, pr: item.pr, failedAt: item.failedAt ?? round.started, attempts: (item.attempts ?? 0) + 1,
        ...sameName(item.repository, primary) ? {} : { repository: item.repository } }
      // Abandon notification retries after 24 hours of failures so a permanently unreadable thread does not hold source health in error; its cursor stays so a later notification or thread poll still reads what was missed.
      const abandoned = Date.parse(round.started) - Date.parse(retry.failedAt) >= RETRY_WINDOW_MS
      failed(ctx, round, item.repository, item.number, error, abandoned)
      if (!deleted(error) && !abandoned) { retries[key] = retry; continue }
      delete retries[key]
    }
  }
  ctx.atomic(() => {
    for (const { part } of parts) if (read.has(part)) state.set(KV.github.since(part), cursorAt(round.started))
    state.set(KV.github.retries, retries)
  })
  return { count, interval }
}
async function readNotified(ctx: SourceContext, round: Round, repository: string, number: number, item: Retry): Promise<void> {
  const { since } = item
  const primary = ctx.deployment.repository
  const commands = commandsOf(ctx, repository, round.signal)
  let isPr = item.pr
  if (!isPr) {
    const issue = await commands.api(IssueSchema, `issues/${number}`)
    // `issues/<n>` also returns PRs with `pull_request` set; handle them in the PR branch below.
    isPr = !!issue.pull_request
    if (!isPr) {
      // An Issue opened by someone other than the agent since the cursor brings its body so a mention in it reaches the gate.
      // A mention added by a later edit to the body is not read: only the author can be the actor of the body.
      const { login } = ctx.deployment.github
      const opened = Date.parse(issue.created_at) >= Date.parse(since) && !sameName(issue.user.login, login)
      if (opened) await ctx.receive(issueTrigger(issue, login, repository, primary))
      await intakeComments(ctx, { repository, number, isPr: false, url: issue.html_url }, since, round)
      nameThread(ctx, repository, number, issue.title)
    }
  }
  if (isPr) {
    const pr = await pull(ctx, round, repository, number)
    // Emit a PR description trigger for PRs opened since the cursor; its ID is the same as the one produced by the repository PR stream.
    const { login } = ctx.deployment.github
    if (pr.created_at && Date.parse(pr.created_at) >= Date.parse(since) && !sameName(pr.user.login, login)) {
      const opened = { number, title: pr.title ?? '', body: pr.body, user: pr.user, created_at: pr.created_at, html_url: pr.html_url }
      await ctx.receive(pullTrigger(opened, login, repository, primary))
    }
    await intakeComments(ctx, { repository, number, isPr: true, url: pr.html_url, prAuthor: pr.user.login }, since, round)
    if (pr.title) nameThread(ctx, repository, number, pr.title)
  }
  ctx.state.set(KV.github.cursor(cursorPart(ctx, repository, number)), cursorAt(round.started))
  ctx.threads.patch(threadOf(ctx, repository, number), { pollError: undefined })
}
/** Reads and observes a PR at most once per polling round. */
function pull(ctx: SourceContext, round: Round, repository: string, number: number): Promise<Pull> {
  const id = pullPart(repository, number)
  let read = round.pulls.get(id)
  if (!read) {
    read = readPull(ctx, repository, number, round.signal).then(async pr => { await observePull(ctx, pr); return pr })
    round.pulls.set(id, read)
  }
  return read
}
async function intakeComments(ctx: SourceContext, ref: PullRef, since: string, round: Round): Promise<void> {
  const commands = commandsOf(ctx, ref.repository, round.signal)
  const { login } = ctx.deployment.github
  const primary = ctx.deployment.repository
  const kinds = ref.isPr ? ['conversation', 'inline', 'review'] as const : ['conversation'] as const
  for (const kind of kinds) {
    const suffix = `&since=${encodeURIComponent(since)}`
    const path = kind === 'conversation' ? `issues/${ref.number}/comments?per_page=100${suffix}` : kind === 'inline' ? `pulls/${ref.number}/comments?per_page=100${suffix}` : `pulls/${ref.number}/reviews?per_page=100`
    const comments = await commands.pages(CommentSchema, path, round.tally)
    for (const comment of comments) {
      // Stopping mid-read throws so the thread's cursor stays where it was.
      if (stopped(ctx, round)) throw new Error('The GitHub Source stopped during the poll')
      const timestamp = Date.parse(comment.updated_at ?? comment.submitted_at ?? comment.created_at ?? '')
      if (!Number.isFinite(timestamp) || timestamp < Date.parse(since)) continue
      if (sameName(comment.user.login, login)) continue
      // A review decision without a body still reaches the ticket: a worker may be waiting for that approval.
      const trigger = commentTrigger(comment, ref, kind, login, primary)
      if (trigger.text) await ctx.receive(trigger)
    }
  }
}
export async function pollTicketPulls(ctx: SourceContext, signal?: AbortSignal, round = newRound(signal)): Promise<void> {
  const refs = [...new Map(ctx.tickets.open().flatMap(ticket => pullsOf(ticket, ctx.deployment.repository, true))
    .map(ref => [pullPart(ref.repository, ref.number), ref])).values()]
  for (const { repository, number } of refs) {
    if (stopped(ctx, round)) return
    try {
      const pr = await pull(ctx, round, repository, number)
      if (pr.state !== 'closed' && !pr.merged) await pollChecks(ctx, round, repository, number, pr)
    } catch (error) { if (!stopped(ctx, round)) failed(ctx, round, repository, number, error) }
  }
}
/** Polls a PR's CI checks; only changes after the first baseline observation become Triggers. */
async function pollChecks(ctx: SourceContext, round: Round, repository: string, number: number, pr: Pull): Promise<void> {
  const snapshot = await pullChecks(commandsOf(ctx, repository, round.signal), pr.head.sha, round.tally)
  const fingerprint = key(JSON.stringify(snapshot))
  const name = KV.github.ci(cursorPart(ctx, repository, number))
  const previous = ctx.state.get(name)
  if (previous?.fingerprint === fingerprint) return
  const revision = previous ? previous.revision + 1 : 0
  if (previous) await ctx.receive(ciTrigger(pr, revision, ciSummary(snapshot, `PR #${number}`, `github/pulls/${number}/checks`), ctx.deployment.repository))
  ctx.state.set(name, { fingerprint, revision })
  ctx.threads.describe(threadOf(ctx, repository, number), { facts: { ci: ciFact(ciCounts(snapshot)) } })
}
function nameThread(ctx: SourceContext, repository: string, number: number, title: string): void {
  const thread = threadOf(ctx, repository, number)
  ctx.threads.patch(thread, { title })
  ctx.threads.describe(thread, { label: `#${number} ${title}`, facts: { number: { value: `#${number}` } } })
}
/** The repository and number a subscribed Issue/PR Thread belongs to, preferring the repository its Trigger recorded. */
function threadTarget(ctx: SourceContext, thread: Thread): { repository: string; number: number } | undefined {
  const target = githubThreadTarget(thread.key, ctx.deployment.repository)
  if (!target) return undefined
  const recorded = thread.meta.repository
  return typeof recorded === 'string' && watched(ctx).some(name => sameName(name, recorded)) ? { repository: recorded, number: target.number } : target
}
/** Polls subscribed Issue and PR Threads not already read in this round; a deleted (410) Issue is still polled within the horizon (costing one read) and does not fail the round. */
export async function pollThreads(ctx: SourceContext, signal?: AbortSignal, round = newRound(signal)): Promise<void> {
  await pollEach(ctx, SOURCE, () => stopped(ctx, round), async thread => {
    const target = threadTarget(ctx, thread)
    try { await pollThread(ctx, round, thread) }
    catch (error) {
      if (stopped(ctx, round)) throw error
      if (deleted(error)) round.dropped.push(target ? label(ctx, target.repository, target.number) : thread.key)
      else round.failures.push(`${thread.key}: ${String(error)}`)
      throw error
    }
  }, thread => {
    const target = threadTarget(ctx, thread)
    return !!target && round.read.has(pullPart(target.repository, target.number))
  })
}
async function pollThread(ctx: SourceContext, round: Round, thread: Thread): Promise<void> {
  // The default branch's CI Thread has no Issue or PR to read; its CI arrives as Triggers.
  if (thread.ref.id.startsWith('ci:')) return
  const target = threadTarget(ctx, thread)
  if (!target) throw new Error('Subscribed thread has no GitHub issue or PR number')
  const { repository, number } = target
  const primary = ctx.deployment.repository
  round.read.add(pullPart(repository, number))
  const commands = commandsOf(ctx, repository, round.signal)
  if (typeof thread.meta.isPr !== 'boolean' || typeof thread.meta.title !== 'string') {
    const issue = await commands.api(IssueSchema, `issues/${number}`)
    ctx.threads.patch(thread.key, { repository, number, isPr: !!issue.pull_request, url: issue.html_url })
    if (issue.title) nameThread(ctx, repository, number, issue.title)
    thread = ctx.threads.get(thread.key) ?? thread
  }
  const checkpoint = KV.github.cursor(cursorPart(ctx, repository, number))
  const since = ctx.state.get(checkpoint) ?? thread.createdAt
  if (thread.meta.isPr === true) {
    const pr = await pull(ctx, round, repository, number)
    await intakeComments(ctx, { repository, number, isPr: true, url: pr.html_url, prAuthor: pr.user.login }, since, round)
  } else await intakeComments(ctx, { repository, number, isPr: false }, since, round)
  ctx.state.set(checkpoint, cursorAt(round.started))
}
