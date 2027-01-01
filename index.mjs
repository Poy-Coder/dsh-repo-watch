/**
 * dsh-repo-watch — a repository watchtower for DSH.
 *
 * The premise: a maintainer does not open GitHub on a schedule, so anything that
 * only exists inside a notification list is effectively invisible. This plugin
 * polls in the background, keeps its own state, and speaks only when a thread
 * *enters* the state "someone is waiting on you".
 *
 * Design notes that matter more than the code:
 *   - GitHub's read flag is not used. Opening a notification marks it read and
 *     loses it forever (the problem octobox exists to solve), so the plugin keeps
 *     its own pending/seen/done state in `~/.dsh/repo-watch.json`.
 *   - Decisions live in `lib/triage.mjs` as pure functions; this file only wires
 *     them to the network, a timer, and the chat channel.
 *   - It never writes to GitHub. No comment, no label, no close.
 */
import { readFileSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'

import z from '@deepseek-ai/schemastery'

import { excerptOf, issueState, lastHumanComment, listClosedIssues, listNotifications, listOwnRepos, listRepoIssues, resolveToken, whoami } from './lib/github.mjs'
import { countsOf, loadState, pruneThreads, saveState, statePath, upsertThread } from './lib/state.mjs'
import { classify, priorityOf, progressOf, similarTo } from './lib/insight.mjs'
import { logRecord } from './lib/log.mjs'
import { refreshVersionCache, updateNotice, versionCachePath } from './lib/update.mjs'
import { bucketHint, bucketOf, bucketText, closureTargets, effectivePending, foreignThreadsOf, inQuietHours, isBotLogin, judgeNotification, judgeRepoItem, partitionQueue, reasonText, shouldNotify, threadOf } from './lib/triage.mjs'

export const name = 'repo-watch'

/**
 * `tools` is a hard dependency: the plugin's whole surface is four tools, and
 * reaching for `ctx.tools` without declaring it fails activation with
 * "cannot get property \"tools\" without inject".
 */
export const inject = ['tools']

export const Config = z.object({
  repos: z.array(z.string()).default([])
    .description('Repositories to watch ("owner/name"). Empty discovers every non-fork repo the token owns.'),
  reposRefreshMinutes: z.number().default(60)
    .description('How often to re-discover owned repositories when `repos` is empty. 0 = discover only at startup.'),
  pollMinutes: z.number().default(15).description('How often the background poll runs.'),
  notify: z.boolean().default(true).description('Send "someone is waiting" messages to the chat. Off = local state only.'),
  pushTool: z.string().default('')
    .description('Tool used to deliver a message (e.g. feishu_send_message). Empty picks the first *_send_message on this DSH.'),
  quietHours: z.string().default('23-8')
    .description('Local hours with no messages, "23-8". Anything arriving then is folded into the next daytime message.'),
  maxP0PerHour: z.number().default(1).description('At most this many "waiting" messages per hour; extra ones merge.'),
  backfillDays: z.number().default(30).description('First run only: how far back to look so the state file starts informed.'),
  recheckForeignThreads: z.boolean().default(true)
    .description('Re-read threads filed in repositories you do not own each poll, so a merged or closed PR stops asking for attention.'),
  closedLookbackHours: z.number().default(24)
    .description('Re-scan this many hours of closures each poll, so a closed issue settles its thread. Must be wider than the poll interval; the poll watermark cannot be used because it only moves forward.'),
  tokenEnv: z.string().default('GITHUB_TOKEN').description('Credential reference holding the GitHub token.'),
  muteBots: z.boolean().default(true).description('Ignore bot accounts ([bot], dependabot, github-actions…).'),
  stateFile: z.string().default('').description('Override the state path (defaults to ~/.dsh/repo-watch.json).'),
})

const oneHour = 60 * 60 * 1000

/** Mutable per-process view of the schedule; a reload rebuilds it from the state file. */
const runtime = {
  ready: false,
  lastPollAt: 0,
  lastPollError: '',
  lastPushAt: 0,
  lastPushResult: '',
  lastNoChannelAt: 0,
  pushesThisHour: 0,
  hourStartedAt: 0,
  token: '',
  me: '',
  tools: undefined,
  repos: [],
  reposFetchedAt: 0,
  pendingQueue: [],
  latestVersion: '',
}

/** Messages held while no channel exists — bounded, so a channel-less setup cannot grow forever. */
const MAX_QUEUE = 100
/** Do not repeat the "no channel" complaint on every poll. */
const NO_CHANNEL_QUIET_MS = 60 * 60 * 1000

/**
 * The channel tool this plugin would deliver through, if any.
 *
 * Exposed so `repo_watch_status` can answer "where do my messages go" and
 * "why did nothing arrive" without reading code — a DSH with no channel plugin
 * has nowhere to push, and that has to be visible rather than silent.
 *
 * @returns {string} tool name, or '' when no channel is installed
 */
export function pushTargetName(config = {}) {
  const tools = runtime.tools
  if (!tools) return ''
  let names = []
  try {
    // DSH 0.3 removed `definitions()`; ToolRegistry exposes the visible entries
    // through `getAll()`. Keep the old name for 0.2 installations.
    if (typeof tools.getAll === 'function') {
      names = tools.getAll().map((definition) => String(definition?.name ?? ''))
    } else if (typeof tools.definitions === 'function') {
      names = tools.definitions().map((definition) => String(definition?.name ?? ''))
    }
  } catch { return '' }
  const senders = names.filter((toolName) => /_send_message$/.test(toolName))
  const preferred = String(config?.pushTool ?? '').trim()
  return preferred && senders.includes(preferred) ? preferred : (senders[0] ?? '')
}

const errorText = (error) => (error instanceof Error ? error.message : String(error))

/** The running version, read from the manifest this module ships with. */
export function readRunningVersion() {
  try {
    const raw = readFileSync(new URL('./package.json', import.meta.url), 'utf8')
    return String(JSON.parse(raw).version ?? '')
  } catch {
    return ''
  }
}

/**
 * Deliver one piece of text through whatever channel this DSH already has.
 *
 * Reuses the installed IM channel plugin instead of shipping its own transport:
 * the user configured that chat once, and there is no reason to ask twice.
 * Resolved at call time so a disabled channel degrades to "log only".
 */
async function pushText(ctx, config, text) {
  if (config?.notify === false) return { ok: false, reason: 'notify-disabled' }
  const now = Date.now()
  if (now - runtime.hourStartedAt > oneHour) {
    runtime.hourStartedAt = now
    runtime.pushesThisHour = 0
  }
  const limit = Math.max(1, Number(config?.maxP0PerHour ?? 1))
  if (runtime.pushesThisHour >= limit) return { ok: false, reason: 'hourly-limit' }

  const tools = typeof ctx.get === 'function' ? ctx.get('tools') : undefined
  if (!tools || typeof tools.execute !== 'function') return { ok: false, reason: 'no-tools' }
  runtime.tools = tools
  const target = pushTargetName(config)
  if (!target) return { ok: false, reason: 'no-channel' }

  try {
    const batch = await tools.execute({
      calls: [{
        type: 'tool-call',
        id: `repo-watch-${now}`,
        name: target,
        arguments: JSON.stringify({ text }),
      }],
      signal: AbortSignal.timeout(25_000),
    })
    const first = Array.isArray(batch?.results) ? batch.results[0] : undefined
    // 0.3 wraps the outcome as {callId, result}; older builds returned the
    // outcome directly. Accept both so a failed send is never logged as sent.
    const outcome = first?.result ?? first
    if (outcome?.isError) return { ok: false, reason: `tool-error: ${target}` }
    runtime.pushesThisHour += 1
    runtime.lastPushAt = now
    // Log the delivery, not just the attempt: "why did I get no push" is only
    // answerable if a successful send leaves a record.
    logRecord({ event: 'push', result: 'sent', level: 'info', tool: target, chars: String(text ?? '').length })
    return { ok: true, tool: target }
  } catch (error) {
    return { ok: false, reason: `dispatch-failed: ${errorText(error)}` }
  }
}

/** "2026-10-16" as "10-16", and today's as "今天". */
function shortDay(at) {
  const value = Number(at)
  if (!value) return ''
  const date = new Date(value)
  const today = new Date()
  const sameDay = date.getFullYear() === today.getFullYear()
    && date.getMonth() === today.getMonth()
    && date.getDate() === today.getDate()
  if (sameDay) return '今天'
  const mm = String(date.getMonth() + 1).padStart(2, '0')
  const dd = String(date.getDate()).padStart(2, '0')
  return `${mm}-${dd}`
}

/**
 * The one message this plugin sends.
 *
 * It is a roll-call, not a dump. Listing every thread with its excerpt felt wrong
 * in practice: a push is read on a phone in two seconds, and four paragraphs of
 * somebody else's comment is more than that moment can absorb. So the message says
 * how many there are, where they come from, split by what they want from you, and
 * how to ask for the detail — which is one reply away, in the same chat.
 *
 * Plain text by design: no emoji, no decoration. The wording says 查看 rather than
 * 看 because a one-character prompt reads like a typo, even though short replies
 * are exactly what the digest accepts.
 */
function composeWaitingMessage(entries) {
  const buckets = { reply: [], action: [], other: [] }
  for (const entry of entries) buckets[bucketOf(entry.reason)].push(entry)
  const total = entries.length
  const head = `有 ${total} 条新消息（来源：GitHub）`
  const lines = [head, '']
  for (const key of ['reply', 'action', 'other']) {
    const count = buckets[key].length
    if (count === 0) continue
    lines.push(`· ${bucketText(key)} ${count} 条 — ${bucketHint(key)}`)
  }
  lines.push('')
  const hints = ['回复「查看」查看全部明细']
  if (buckets.reply.length) hints.push('「查看 1」只看需要你回复的')
  if (buckets.action.length) hints.push('「查看 2」只看需要你处理的')
  lines.push(`${hints.join('；')}。`)
  const newest = entries
    .slice()
    .sort((a, b) => Number(b.lastActivityAt ?? 0) - Number(a.lastActivityAt ?? 0))[0]
  if (newest) {
    const kind = String(newest.thread?.kind ?? newest.kind ?? '')
    const kindText = kind === 'pr' ? '（PR）' : kind === 'issue' ? '（issue）' : ''
    const title = newest.title ? `　${newest.title}` : ''
    lines.push(`最近一条：${newest.key}${title}${kindText}`)
  }
  return lines.join('\n')
}

/**
 * Fold newly noticed activity into the stored list.
 *
 * One entry per thread (the newest wins), bounded, and pruned by age: this list
 * exists so "what else moved" can be answered, not as an archive.
 */
function mergeActivity(previous, noticed, now) {
  const byKey = new Map()
  for (const item of Array.isArray(previous) ? previous : []) {
    if (item?.key) byKey.set(item.key, item)
  }
  for (const item of noticed) {
    const existing = byKey.get(item.key)
    if (!existing || Number(item.at ?? 0) >= Number(existing.at ?? 0)) byKey.set(item.key, item)
  }
  const keepMs = 30 * 24 * 60 * 60 * 1000
  return [...byKey.values()]
    .filter((item) => now - Number(item.at ?? 0) <= keepMs)
    .sort((a, b) => Number(b.at ?? 0) - Number(a.at ?? 0))
    .slice(0, 200)
}

/**
 * One poll: notifications (someone acted toward me) + repo scan (someone opened
 * something of mine). Both paths feed the same judgement and the same state file.
 */
async function pollOnce(ctx, config) {
  const token = runtime.token || resolveToken(config?.tokenEnv)
  if (!token) {
    runtime.lastPollError = 'no GitHub token (credentials refs GITHUB_TOKEN, or GH_TOKEN)'
    return { ok: false, reason: 'no-token' }
  }
  runtime.token = token
  if (!runtime.me) runtime.me = await whoami(token)
  if (!runtime.me) {
    runtime.lastPollError = 'token rejected by /user'
    return { ok: false, reason: 'bad-token' }
  }
  const now = Date.now()
  const candidates = []
  const failures = []
  const commentCache = new Map()
  // One comments lookup per thread per poll, shared by the notification and
  // repo-scan paths. `undefined` is cached too so a failed lookup is not retried
  // in the same poll.
  const newestHumanComment = async (thread) => {
    if (commentCache.has(thread.key)) return commentCache.get(thread.key)
    const found = await lastHumanComment(token, thread, {})
    commentCache.set(thread.key, found)
    return found
  }

  let repos = Array.isArray(config?.repos) ? config.repos.filter(Boolean) : []
  if (repos.length === 0) {
    // Empty `repos` means "discover my own repos". Re-discover on a schedule:
    // a repo created after startup used to stay invisible until DSH restarted.
    const refreshMinutes = Math.max(0, Number(config?.reposRefreshMinutes ?? 60))
    const refreshMs = refreshMinutes * 60_000
    const stale = refreshMs > 0 && (!runtime.reposFetchedAt || now - runtime.reposFetchedAt >= refreshMs)
    if (runtime.repos.length === 0 || stale) {
      const discovered = await listOwnRepos(token)
      if (discovered.ok) {
        runtime.repos = [...new Set([...runtime.repos, ...discovered.items])]
        runtime.reposFetchedAt = now
      } else if (runtime.repos.length === 0) {
        failures.push(`repos: ${discovered.error ?? discovered.status}`)
      }
    }
    repos = runtime.repos
  }

  const state = loadState(config ?? {})
  const backfill = Math.max(1, Number(config?.backfillDays ?? 30)) * 24 * 60 * 60 * 1000
  const since = state.watermark > 0 ? state.watermark : now - backfill

  const notifications = await listNotifications(token, {})
  if (!notifications.ok) failures.push(`notifications: ${notifications.error ?? notifications.status}`)
  for (const notification of notifications.items) {
    const thread = threadOf(notification?.subject?.url ?? notification?.subject?.latest_comment_url)
    if (!thread) continue
    let actor = ''
    let snippet = ''
    let spokeAt = 0
    const reason = String(notification.reason ?? '')
    if (reason === 'author' || reason === 'comment') {
      const last = await newestHumanComment(thread)
      actor = String(last?.author ?? '')
      snippet = String(last?.text ?? '')
      spokeAt = Number(last?.at ?? 0)
    }
    // Mute bots by who spoke, not by what the title looks like: the first version
    // tested the subject title for a "[bot]" suffix, which never matched the actor.
    if (config?.muteBots !== false && actor && isBotLogin(actor)) continue
    const verdict = judgeNotification({ notification, me: runtime.me, lastActor: actor })
    candidates.push({
      key: thread.key, thread, actor, snippet, spokeAt, verdict,
      title: String(notification?.subject?.title ?? ''),
      url: `https://github.com/${thread.repo}/${thread.kind === 'pr' ? 'pull' : 'issues'}/${thread.number}`,
      lastActivityAt: spokeAt || Date.parse(notification?.updated_at ?? '') || now,
    })
  }

  for (const repo of repos) {
    const result = await listRepoIssues(token, repo, { since })
    if (!result.ok) { failures.push(`${repo}: ${result.error ?? result.status}`); continue }
    for (const issue of result.items) {
      const thread = threadOf(issue?.url)
      if (!thread) continue
      const author = String(issue?.user?.login ?? '')
      const created = Date.parse(issue?.created_at ?? '') || 0
      const updated = Date.parse(issue?.updated_at ?? '') || 0
      let actor = author
      let snippet = excerptOf(issue?.body ?? '')
      let spokeAt = created
      // `updated_at` moves when *we* comment, label or edit too. Only the newest
      // human comment says who actually spoke last; otherwise our own reply left
      // the original author/body looking like a fresh report from them.
      if (author !== runtime.me && updated > created) {
        const last = await newestHumanComment(thread)
        if (last?.author) {
          actor = last.author
          snippet = last.text
          spokeAt = Number(last.at) || spokeAt
        }
      }
      // Own-created issues deliberately stay on the notification path above;
      // this repo-scan rule only ever demotes the *external author* case.
      const verdict = judgeRepoItem({ issue, me: runtime.me, lastActor: author === runtime.me ? '' : actor })
      candidates.push({
        key: thread.key, thread, actor, verdict, snippet, spokeAt,
        title: String(issue?.title ?? ''),
        url: String(issue?.html_url ?? ''),
        lastActivityAt: spokeAt || updated || now,
      })
    }
  }

  const fresh = []
  const noticed = []
  for (const candidate of candidates) {
    if (!candidate.verdict.pending) {
      // Activity that does not need an answer is still activity: it is what the
      // "quiet" digest is for, and throwing it away would make that digest empty.
      if (!/^(i-spoke-last|already-read|closed|mine)$/.test(candidate.verdict.reason)) {
        noticed.push({
          key: candidate.key,
          title: candidate.title,
          actor: candidate.actor,
          text: candidate.snippet,
          reason: candidate.verdict.reason,
          at: candidate.lastActivityAt,
        })
      }
      continue
    }
    const previous = state.threads[candidate.key]
    // A verdict of "pending" is not permission to re-open a settled thread: the
    // judgement stays true until the other side speaks again, so writing it back
    // unconditionally erased `ack done` on the next poll.
    const pending = effectivePending({
      pending: candidate.verdict.pending,
      previous: previous?.state,
      lastActivityAt: candidate.lastActivityAt,
      stateSince: Number(previous?.stateSince ?? 0),
    })
    const notify = shouldNotify({
      previous: previous?.state,
      pending,
      lastActivityAt: candidate.lastActivityAt,
      stateSince: Number(previous?.stateSince ?? 0),
      snoozeUntil: Number(previous?.snoozeUntil ?? 0),
      now,
    })
    upsertThread(state, candidate.key, {
      kind: candidate.thread.kind,
      title: candidate.title,
      lastActor: candidate.actor,
      lastText: candidate.snippet,
      lastActivityAt: candidate.lastActivityAt,
      reason: candidate.verdict.reason,
      url: candidate.url,
    }, { pending, notify })
    if (notify) fresh.push({ ...candidate, reason: candidate.verdict.reason })
  }

  // A closure is the one transition the open scan cannot see: settle those threads
  // so a resolved report stops asking for attention.
  //
  // The window is NOT the poll watermark: the watermark means "already polled up to",
  // so anything closed before it is invisible forever. The first version used it and
  // never settled anything — the issue was closed at 08:56, the watermark had already
  // moved to 09:47. Re-scanning a fixed lookback is idempotent because a settled
  // thread is skipped.
  const lookbackHours = Math.max(1, Number(config?.closedLookbackHours ?? 24))
  const closedSince = now - lookbackHours * 60 * 60 * 1000
  const closed = []
  for (const repo of repos) {
    const result = await listClosedIssues(token, repo, { since: closedSince })
    if (!result.ok && result.status !== 304) { failures.push(`closed ${repo}: ${result.error ?? result.status}`); continue }
    for (const key of closureTargets({ items: result.items, threads: state.threads })) {
      const thread = state.threads[key]
      thread.state = 'done'
      thread.stateSince = now
      thread.snoozeUntil = 0
      thread.resolvedBy = 'closed'
      closed.push(key)
      logRecord({ event: 'inbound', result: 'settled-by-closure', level: 'info', thread: key })
    }
  }

  // Threads in other people's repositories are invisible to the scans above: the
  // notification list only reports *new* activity, so a PR merged or closed there
  // stayed "waiting on you" forever. Check those few directly — capped, because a
  // user could in principle track hundreds.
  if (config?.recheckForeignThreads !== false) {
    const foreign = foreignThreadsOf({ threads: state.threads, ownRepos: repos }).slice(0, 30)
    for (const item of foreign) {
      const result = await issueState(token, item.repo, item.number, {})
      if (!result.ok) {
        // A thread we cannot read is not a resolved thread: leave it, note it.
        if (result.status !== 404) failures.push(`state ${item.key}: ${result.error ?? result.status}`)
        continue
      }
      if (result.state !== 'closed') continue
      const thread = state.threads[item.key]
      if (!thread) continue
      thread.state = 'done'
      thread.stateSince = now
      thread.snoozeUntil = 0
      thread.resolvedBy = 'closed-elsewhere'
      closed.push(item.key)
      logRecord({ event: 'inbound', result: 'settled-elsewhere', level: 'info', thread: item.key, repo: item.repo })
    }
  }

  state.activity = mergeActivity(state.activity, noticed, now)
  state.watermark = now
  pruneThreads(state, now)
  saveState(config ?? {}, state)

  runtime.lastPollAt = now
  runtime.lastPollError = failures.join('; ')

  if (fresh.length > 0 && config?.notify !== false) runtime.pendingQueue.push(...fresh)
  return { ok: true, scanned: candidates.length, fresh: fresh.length, closed: closed.length, failures }
}

/** Flush queued "waiting" items, respecting the quiet window. */
async function flushQueue(ctx, config) {
  if (runtime.pendingQueue.length === 0) return
  const hour = new Date().getHours()
  if (inQuietHours(hour, config?.quietHours)) return
  // Re-read the stored state before sending: an entry queued last night may have been
  // resolved since (closure, ack, snooze), and announcing it would be a roll-call for
  // work that is already done.
  const { live, dropped } = partitionQueue(runtime.pendingQueue, loadState(config ?? {}).threads)
  runtime.pendingQueue.length = 0
  if (dropped > 0) logRecord({ event: 'push', result: 'dropped-settled', level: 'info', count: dropped })
  if (live.length === 0) return
  const sent = await pushText(ctx, config, composeWaitingMessage(live))
  runtime.lastPushResult = sent.ok ? 'sent' : String(sent.reason ?? 'failed')
  if (sent.ok) return
  logRecord({ event: 'push', result: 'skipped', level: 'warn', reason: sent.reason, count: live.length })
  // No channel at all is a configuration state, not a transient failure: hold the
  // messages (bounded), and say so once an hour instead of every poll.
  if (sent.reason === 'no-channel' && Date.now() - runtime.lastNoChannelAt > NO_CHANNEL_QUIET_MS) {
    runtime.lastNoChannelAt = Date.now()
    ctx.logger?.warn?.('repo-watch: no *_send_message tool found — waiting messages are queued, not delivered. Install a channel plugin (dsh-channel-feishu / dsh-channel-wechat-ilink) or set pushTool.')
  }
  runtime.pendingQueue.unshift(...live)
  if (runtime.pendingQueue.length > MAX_QUEUE) {
    const trimmed = runtime.pendingQueue.length - MAX_QUEUE
    runtime.pendingQueue.splice(MAX_QUEUE)
    logRecord({ event: 'push', result: 'queue-trimmed', level: 'warn', dropped })
  }
}


export function apply(ctx, config) {
  // Remember the tool registry at activation: `repo_watch_status` otherwise
  // claims "no channel" until the first push attempt has resolved it.
  runtime.tools = ctx?.tools ?? (typeof ctx?.get === 'function' ? ctx.get('tools') : undefined)
  ctx.tools.register(statusTool(config))
  ctx.tools.register(digestTool(config))
  ctx.tools.register(ackTool(config))
  ctx.tools.register(checkTool(ctx, config))

  // Ask the registry once a day whether a newer version exists; `repo_watch_status`
  // reports it. Fire and forget: an offline registry must not delay startup.
  void refreshVersionCache({
    name: 'dsh-repo-watch',
    version: readRunningVersion(),
    stateFile: versionCachePath('repo-watch'),
  }).then((info) => {
    runtime.latestVersion = String(info.latest ?? '')
  }).catch(() => {})

  ctx.effect(() => {
    let disposed = false
    const minutes = Math.max(1, Number(config?.pollMinutes ?? 15))
    const tick = async () => {
      if (disposed) return
      try {
        await pollOnce(ctx, config)
        await flushQueue(ctx, config)
      } catch (error) {
        runtime.lastPollError = errorText(error)
      }
    }
    // Startup is deferred so plugin activation stays fast and a slow network
    // never delays the rest of the profile.
    const kickoff = setTimeout(() => { void tick() }, 20_000)
    kickoff.unref?.()
    const timer = setInterval(() => { void tick() }, minutes * 60_000)
    timer.unref?.()
    return () => {
      disposed = true
      clearTimeout(kickoff)
      clearInterval(timer)
    }
  }, 'dsh-repo-watch: poller')
}

const statusTool = (config) => ({
  name: 'repo_watch_status',
  description:
    'Report the repository watchtower state: how many threads are pending/seen/done, '
    + 'which repositories are watched, when the last poll ran, and what failed if anything did. '
    + 'Use it before answering questions about GitHub activity.',
  parameters: { type: 'object', properties: {}, additionalProperties: false },
  output: {
    schema: { type: 'object', properties: { ok: { type: 'boolean' }, text: { type: 'string' } }, required: ['ok'], additionalProperties: true },
    render(_args, value) { return [{ type: 'text', text: String(value?.text ?? '') }] },
  },
  async execute() {
    const state = loadState(config ?? {})
    const counts = countsOf(state)
    const watched = (config?.repos?.length ? config.repos.join(', ') : runtime.repos.join(', ')) || '(尚未发现)'
    const lines = [
      `待你处理：${counts.pending} · 已看过：${counts.seen} · 已完成：${counts.done}`,
      `监视仓库：${watched}`,
      `仓库发现：${runtime.reposFetchedAt ? new Date(runtime.reposFetchedAt).toLocaleString() : '(尚未发现)'} · ${config?.repos?.length ? '手动列表' : `自动刷新 ${Math.max(0, Number(config?.reposRefreshMinutes ?? 60))} 分钟`}`,
      `推送通道：${pushTargetName(config) || '(没有 *_send_message 工具——消息进不了任何聊天)'}`,
      `排队未发：${runtime.pendingQueue.length}${runtime.pendingQueue.length > 0 && !pushTargetName(config) ? '（装上通道插件或设 pushTool 后自动补发）' : ''}`,
      `上次推送：${runtime.lastPushAt ? `${new Date(runtime.lastPushAt).toLocaleString()}（${runtime.lastPushResult || 'sent'}）` : '还没推过'}`,
      `上次轮询：${runtime.lastPollAt ? new Date(runtime.lastPollAt).toLocaleString() : '还没跑过'}`,
      `登录身份：${runtime.me || '(未知)'}`,
      ...(() => {
        const notice = updateNotice({ version: readRunningVersion(), latest: runtime.latestVersion })
        return notice ? [notice] : []
      })(),
      `状态文件：${statePath(config ?? {})}`,
    ]
    if (runtime.lastPollError) lines.push(`上次错误：${runtime.lastPollError}`)
    return { ok: true, text: lines.join('\n') }
  },
})

/**
 * Which stored threads a digest lists.
 *
 * `deep` is `waiting` with more detail — it must select the same set. The first
 * version sent it down the "not pending" branch, so `deep` silently returned
 * "没有其他活动。" against four pending threads (found by calling the real tool, not
 * by previewing it).
 *
 * @param {Record<string, object>} threads
 * @param {{ wanted: string, bucket?: string, now?: number }} options
 * @returns {Array<[string, object]>} newest activity first
 */
export function selectDigestRows(threads, { wanted = 'waiting', bucket = 'all', now = Date.now() } = {}) {
  const wantsPending = wanted === 'waiting' || wanted === 'deep'
  // A snoozed thread stays owed after its window passes: the snooze was "not now",
  // not "never". `ack seen` (no snooze) is the one state that leaves the list, which
  // is why the test is `snoozeUntil > 0` rather than "still snoozed".
  const wasSnoozed = (thread) => thread?.state === 'seen' && Number(thread?.snoozeUntil ?? 0) > 0
  return Object.entries(threads ?? {})
    .filter(([, thread]) => {
      if (wantsPending) return thread?.state === 'pending' || wasSnoozed(thread)
      return thread?.state !== 'pending' && !wasSnoozed(thread)
    })
    .filter(([, thread]) => bucket === 'all' || bucketOf(thread?.reason) === bucket)
    .sort((a, b) => Number(b[1]?.lastActivityAt ?? 0) - Number(a[1]?.lastActivityAt ?? 0))
}

const digestTool = (config) => ({
  name: 'repo_watch_digest',
  description:
    'List the threads the watchtower is tracking, with who spoke last and what they said. '
    + 'Call this whenever the user asks to see the detail after a watchtower push: "查看", "详情", '
    + '"展开", "看", "列表" all mean bucket "all"; "查看 1" / "看1" means bucket "reply"; '
    + '"查看 2" / "看2" means "action". Users reply briefly, so match on the intent, not on an exact word. '
    + 'kind="waiting" (default) returns what needs the user, "quiet" returns the rest, "deep" adds '
    + 'the stored reason and last actor for each thread.',
  parameters: {
    type: 'object',
    properties: {
      kind: { type: 'string', enum: ['waiting', 'quiet', 'deep'], description: 'Which digest to produce.' },
      bucket: {
        type: 'string',
        enum: ['all', 'reply', 'action', 'other'],
        description: 'Narrow to one bucket of the push roll-call: reply (someone answered you), action (someone opened something in your repos), all.',
      },
      limit: { type: 'number', description: 'Maximum threads to list (default 20).' },
    },
    required: ['kind'],
    additionalProperties: false,
  },
  output: {
    schema: { type: 'object', properties: { ok: { type: 'boolean' }, text: { type: 'string' } }, required: ['ok'], additionalProperties: true },
    render(_args, value) { return [{ type: 'text', text: String(value?.text ?? '') }] },
  },
  async execute(args) {
    const state = loadState(config ?? {})
    const limit = Math.max(1, Number(args?.limit ?? 20))
    const wanted = String(args?.kind ?? 'waiting')
    const bucket = String(args?.bucket ?? 'all')

    // `quiet` answers "what else moved", which is activity, not threads: those
    // entries did not become pending, so they are not in the state machine.
    if (wanted === 'quiet') {
      const items = (Array.isArray(state.activity) ? state.activity : []).slice(0, limit)
      if (items.length === 0) return { ok: true, text: '最近没有其他动静。' }
      const lines = [`最近 ${items.length} 条其他动静：`]
      items.forEach((item, index) => {
        lines.push('')
        lines.push(`${index + 1}. ${item.key}${item.title ? `　${item.title}` : ''}`)
        lines.push(`   ${reasonText(item.reason)}${item.actor ? ` · ${item.actor}` : ''}${item.at ? `（${shortDay(item.at)}）` : ''}`)
        if (item.text) lines.push(`   ${item.text}`)
      })
      return { ok: true, text: lines.join('\n') }
    }

    const nowMs = Date.now()
    const rows = selectDigestRows(state.threads, { wanted, bucket, now: nowMs })
    if (rows.length === 0) {
      return { ok: true, text: wanted === 'waiting' || wanted === 'deep' ? '没有需要你处理的。' : '没有其他活动。' }
    }
    const shown = rows.slice(0, limit)
    const head = shown.length === 1 ? '1 条' : `${shown.length} 条`
    const lines = [`共 ${rows.length} 条，显示 ${head}：`]
    shown.forEach(([key, thread], index) => {
      lines.push('')
      lines.push(`${index + 1}. ${key}${thread.title ? `　${thread.title}` : ''}`)
      lines.push(`   ${reasonText(thread.reason, thread.kind)}`)
      const when = shortDay(thread.lastActivityAt)
      if (thread.lastActor) {
        lines.push(`   ${thread.lastActor}${when ? `（${when}）` : ''}${thread.lastText ? `：${thread.lastText}` : ''}`)
      } else if (when) {
        lines.push(`   ${when}`)
      }
      if (thread.url) lines.push(`   ${thread.url}`)
      const snoozeUntil = Number(thread.snoozeUntil ?? 0)
      if (snoozeUntil > Date.now()) {
        lines.push(`   已延后到 ${new Date(snoozeUntil).toLocaleString()}`)
      } else if (snoozeUntil > 0) {
        // The window passed while nobody acted: say so instead of quietly dropping it.
        lines.push('   延后已到期，等你处理')
      }
      if (wanted === 'deep') {
        const classification = classify({ title: thread.title, kind: thread.kind })
        const progress = progressOf(thread.lastText)
        const ageDays = thread.lastActivityAt ? (Date.now() - Number(thread.lastActivityAt)) / 86_400_000 : 0
        const priority = priorityOf({
          classification, title: thread.title, reason: thread.reason,
          ageDays, notifyCount: Number(thread.notifyCount ?? 0), progress,
        })
        lines.push(`   判断：${classification.label} · 优先级${priority.label}（${priority.score >= 0 ? '+' : ''}${priority.score}）`)
        lines.push(`   进展：${progress.label}${progress.signal ? `（依据「${progress.signal}」）` : ''}`)
        if (priority.reasons.length) lines.push(`   理由：${priority.reasons.join('；')}`)
        const similar = similarTo({ key, title: thread.title }, Object.entries(state.threads)
          .filter(([other]) => other !== key)
          .map(([other, entry]) => ({ key: other, ...entry })))
        if (similar.length) {
          lines.push(`   相似：${similar.map((item) => `${item.key}（${item.state}）`).join('、')}`)
        }
        lines.push(`   状态：${thread.state} · 已提醒 ${Number(thread.notifyCount ?? 0)} 次`)
      }
    })
    if (rows.length > shown.length) lines.push('', `……还有 ${rows.length - shown.length} 条，加大 limit 或收窄 bucket。`)
    return { ok: true, text: lines.join('\n') }
  },
})

const ackTool = (config) => ({
  name: 'repo_watch_ack',
  description:
    'Mark a tracked thread as seen, done, or snoozed. This only writes the local state file; '
    + 'GitHub is never modified. A done thread comes back if new activity arrives.',
  parameters: {
    type: 'object',
    properties: {
      thread: { type: 'string', description: 'Thread key, "owner/repo#123".' },
      as: { type: 'string', enum: ['seen', 'done', 'snooze'], description: 'New state.' },
      hours: { type: 'number', description: 'Snooze length when as="snooze" (default 24).' },
    },
    required: ['thread', 'as'],
    additionalProperties: false,
  },
  output: {
    schema: { type: 'object', properties: { ok: { type: 'boolean' }, text: { type: 'string' } }, required: ['ok'], additionalProperties: true },
    render(_args, value) { return [{ type: 'text', text: String(value?.text ?? '') }] },
  },
  async execute(args) {
    const key = String(args?.thread ?? '').trim()
    const target = String(args?.as ?? '').trim()
    const state = loadState(config ?? {})
    const thread = state.threads[key]
    if (!thread) return { ok: false, text: `没有这条记录：${key}` }
    if (target === 'snooze') {
      const hours = Math.max(1, Number(args?.hours ?? 24))
      thread.state = 'seen'
      thread.snoozeUntil = Date.now() + hours * oneHour
      thread.stateSince = Date.now()
    } else if (target === 'seen' || target === 'done') {
      thread.state = target
      thread.stateSince = Date.now()
      thread.snoozeUntil = 0
    } else {
      return { ok: false, text: `未知状态：${target}` }
    }
    saveState(config ?? {}, state)
    // Say what happened in the user's terms: "已延后" is the action, `seen` is an
    // internal state name that reads like the thread was marked read.
    const text = target === 'snooze'
      ? `${key} → 已延后到 ${new Date(Number(thread.snoozeUntil)).toLocaleString()}`
      : `${key} → ${thread.state === 'done' ? '已完成' : '已看过'}`
    return { ok: true, text }
  },
})

const checkTool = (ctx, config) => ({
  name: 'repo_watch_check',
  description: 'Run one poll immediately instead of waiting for the background timer, then report what it found.',
  parameters: { type: 'object', properties: {}, additionalProperties: false },
  output: {
    schema: { type: 'object', properties: { ok: { type: 'boolean' }, text: { type: 'string' } }, required: ['ok'], additionalProperties: true },
    render(_args, value) { return [{ type: 'text', text: String(value?.text ?? '') }] },
  },
  async execute() {
    const result = await pollOnce(ctx, config)
    if (!result.ok) return { ok: false, text: `轮询失败：${result.reason}` }
    await flushQueue(ctx, config)
    return {
      ok: true,
      text: `扫描 ${result.scanned} 条，新增待处理 ${result.fresh} 条`
        + (result.failures?.length ? `\n失败：${result.failures.join('; ')}` : ''),
    }
  },
})

/** Exposed for the smoke test: wiring a delay keeps timers testable. */
export const _internals = { pollOnce, pushText, pushTargetName, runtime, delay, composeWaitingMessage, mergeActivity, selectDigestRows }
