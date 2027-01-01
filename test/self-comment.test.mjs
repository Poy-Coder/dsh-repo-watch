/**
 * Hermetic regression for the repo-scan path: our own comment bumps an
 * issue's `updated_at`, but it is not someone waiting on us.
 *
 * The live incident: the maintainer replied to Trellis #5/#7, acked them done,
 * then the repo scan re-announced both using their old author/body. The
 * notification path already filtered `lastActor === me`; the repo scan did not.
 * These tests drive one complete `pollOnce` with a synthetic GitHub API.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const home = mkdtempSync(join(tmpdir(), 'repo-watch-self-comment-'))
process.env.DSH_HOME = home
const stateFile = join(home, 'repo-watch.json')
const { _internals } = await import('../index.mjs')
const { runtime, pollOnce } = _internals
const realFetch = globalThis.fetch

const now = Date.now()
const iso = (ms) => new Date(ms).toISOString()
const minutesAgo = (n) => now - n * 60_000
const issue = (number, author, created, updated, patch = {}) => ({
  number,
  url: `https://api.github.com/repos/o/r/issues/${number}`,
  html_url: `https://github.com/o/r/issues/${number}`,
  title: `issue ${number}`,
  state: 'open',
  user: { login: author },
  created_at: iso(created),
  updated_at: iso(updated),
  body: `original body from ${author}`,
  ...patch,
})
const comment = (author, at, body) => ({ user: { login: author }, created_at: iso(at), body })

let issues = []
let comments = {}
let notifications = []
const requests = []

globalThis.fetch = async (input) => {
  const url = new URL(String(input))
  requests.push(url.pathname + url.search)
  let data
  if (url.pathname === '/notifications') data = notifications
  else if (url.pathname === '/repos/o/r/issues') data = url.searchParams.get('state') === 'closed' ? [] : issues
  else {
    const match = /^\/repos\/o\/r\/issues\/(\d+)\/comments$/.exec(url.pathname)
    if (!match) throw new Error(`unexpected test URL: ${url}`)
    // The production request sorts by created desc; mirror that order here.
    data = [...(comments[match[1]] ?? [])]
      .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))
  }
  return new Response(JSON.stringify(data), { status: 200, headers: { 'content-type': 'application/json' } })
}

const config = {
  repos: ['o/r'], stateFile, backfillDays: 1, closedLookbackHours: 24,
  recheckForeignThreads: false, muteBots: true, notify: true,
}

async function pollWith({ seed, issueList, threadComments, feed = [] }) {
  issues = issueList
  comments = threadComments
  notifications = feed
  requests.length = 0
  Object.assign(runtime, {
    token: 'test-token', me: 'me', pendingQueue: [], lastPollAt: 0, lastPollError: '',
    repos: [], reposFetchedAt: 0, pushesThisHour: 0, hourStartedAt: 0,
  })
  writeFileSync(stateFile, JSON.stringify({ version: 1, watermark: minutesAgo(60), threads: seed, activity: [] }))
  const result = await pollOnce({ logger: { warn() {} } }, config)
  return { result, state: JSON.parse(readFileSync(stateFile, 'utf8')), queued: [...runtime.pendingQueue] }
}

const doneThread = (patch = {}) => ({
  state: 'done', stateSince: minutesAgo(1), lastActivityAt: minutesAgo(9), lastActor: 'them',
  notifyCount: 1, title: 'old', reason: 'external-issue', ...patch,
})

test('my own comment on an external issue must not re-announce it after ack done', async () => {
  // Our comment is newer than stateSince, which is exactly the false alarm:
  // updated_at moved, but the latest human speaker is me.
  const updated = minutesAgo(0.5)
  const { result, state, queued } = await pollWith({
    seed: { 'o/r#1': doneThread({ stateSince: minutesAgo(1) }) },
    issueList: [issue(1, 'them', minutesAgo(10), updated)],
    threadComments: {
      1: [comment('them', minutesAgo(9), 'report'), comment('me', updated, '统一回复')],
    },
  })
  assert.equal(result.ok, true)
  assert.equal(result.fresh, 0, 'my own comment is not fresh activity waiting on me')
  assert.equal(queued.length, 0)
  assert.equal(state.threads['o/r#1'].state, 'done', 'the ack must survive my own comment bump')
  assert.ok(state.threads['o/r#1'].lastActor === 'them', 'stored origin author is untouched by a non-event')
})

test('an issue bumped without a human comment is not new activity either', async () => {
  const { result, queued, state } = await pollWith({
    seed: { 'o/r#2': doneThread({ stateSince: minutesAgo(2) }) },
    issueList: [issue(2, 'them', minutesAgo(30), minutesAgo(0.2))],
    threadComments: { 2: [] },
  })
  assert.equal(result.fresh, 0, 'a label/edit bump without a newer human speaker stays quiet')
  assert.equal(queued.length, 0)
  assert.equal(state.threads['o/r#2'].state, 'done')
})

test('a real reply from someone else still reopens the external issue', async () => {
  const replyAt = minutesAgo(0.5)
  const { result, queued, state } = await pollWith({
    seed: { 'o/r#3': doneThread({ stateSince: minutesAgo(2) }) },
    issueList: [issue(3, 'them', minutesAgo(20), replyAt)],
    threadComments: {
      3: [comment('them', minutesAgo(9), 'report'), comment('me', minutesAgo(2), 'reply'), comment('third', replyAt, 'another reply')],
    },
  })
  assert.equal(result.fresh, 1)
  assert.equal(queued.length, 1)
  assert.equal(queued[0].key, 'o/r#3')
  const stored = state.threads['o/r#3']
  assert.equal(stored.state, 'pending')
  assert.equal(stored.lastActor, 'third')
  assert.equal(stored.lastText, 'another reply')
})

test('our own issue still wakes when someone replies to it', async () => {
  // The fix filters *our own comments as activity*, not issues authored by us.
  // Repo scan leaves own issues to the notification path; this drives that path.
  const replyAt = minutesAgo(0.4)
  const own = issue(4, 'me', minutesAgo(20), replyAt)
  const notification = {
    id: 'n4', unread: true, reason: 'author', updated_at: iso(replyAt),
    subject: {
      title: 'issue 4', url: 'https://api.github.com/repos/o/r/issues/4',
      latest_comment_url: 'https://api.github.com/repos/o/r/issues/4',
    },
  }
  const { result, queued, state } = await pollWith({
    seed: {}, issueList: [own], feed: [notification],
    threadComments: { 4: [comment('me', minutesAgo(5), 'my own note'), comment('them', replyAt, 'reply to your issue')] },
  })
  assert.equal(result.fresh, 1, 'a reply to an issue I opened is still waiting on me')
  assert.equal(queued.length, 1, 'must not double-count the same thread from notification and repo scan')
  assert.equal(queued[0].key, 'o/r#4')
  const stored = state.threads['o/r#4']
  assert.equal(stored.state, 'pending')
  assert.equal(stored.reason, 'someone-replied-to-my-thread')
  assert.equal(stored.lastActor, 'them')
  assert.equal(stored.lastText, 'reply to your issue')
})

test('our own issue with only our own comment stays quiet', async () => {
  const bump = minutesAgo(0.5)
  const own = issue(5, 'me', minutesAgo(20), bump)
  const { result, queued, state } = await pollWith({
    seed: { 'o/r#5': doneThread({ lastActor: 'me', stateSince: minutesAgo(1) }) },
    issueList: [own], feed: [],
    threadComments: { 5: [comment('me', minutesAgo(5), 'note'), comment('me', bump, 'edited note')] },
  })
  assert.equal(result.fresh, 0)
  assert.equal(queued.length, 0)
  assert.equal(state.threads['o/r#5'].state, 'done')
})

test.after(() => { globalThis.fetch = realFetch })
