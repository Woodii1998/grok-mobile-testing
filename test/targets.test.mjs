import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { sha256 } from '../skills/grok-mobile-testing/scripts/policy.mjs'
import {
  options,
  resolveSource,
  draftRequest,
  selectBuild,
  terminal,
} from '../skills/grok-mobile-testing/scripts/targets.mjs'
import { status, triggerOnce } from '../skills/grok-mobile-testing/scripts/mobile.mjs'

const repo = 'example-org/orbit'
const repoUrl = 'https://github.com/' + repo
const branch = 'feature/preview'
const sha = 'f'.repeat(40)
const pr = { number: 7, state: 'open', base: repo, repo, branch, sha, defaultBranch: 'main' }
const ref = { ref: 'refs/heads/' + branch, type: 'commit', sha }

test('source flags cannot supply approval or inject a GitHub route', () => {
  assert.deepEqual(options(['--pr', '7', '--approved'], true), {
    approved: true,
    target: { pr: 7 },
  })
  assert.deepEqual(options(['--branch', branch], false), { target: { branch } })
  assert.throws(() => options(['--branch', branch], true), /explicit_approval/)
  for (const args of [
    ['--pr'],
    ['--pr', '0'],
    ['--pr', '1/commits'],
    ['--pr', '1', '--branch', branch],
    ['--pr', '1', '--pr', '2'],
    ['--approved'],
  ])
    assert.throws(() => options(args, false))
  for (const name of [
    '',
    'refs/heads/a',
    'factory-data',
    'a..b',
    'a/../b',
    '-h',
    'HEAD',
    sha,
    'a?b',
    'a#b',
    '%2f',
    'a//b',
    'a b',
    'a.lock',
    'a\nb',
    'a;echo',
    'a/',
    'a/.b',
  ])
    assert.throws(() => options(['--branch', name], false), /invalid_branch/)
})

test('a PR must still be open at an exact commit on the same remote branch', () => {
  const get =
    (p = pr, r = ref) =>
    (url) => {
      if (url === 'pulls/7') return p
      if (url === '') return { branch: 'main' }
      assert.equal(url, 'git/ref/heads/' + branch)
      return r
    }
  assert.deepEqual(resolveSource(repo, { pr: 7 }, get()), { sha, target: { pr: 7, branch } })
  assert.deepEqual(resolveSource(repo, { branch }, get()), { sha, target: { branch } })
  assert.deepEqual(
    resolveSource(repo, undefined, (url) => {
      assert.equal(url, 'commits/main')
      return { sha }
    }),
    { sha },
  )
  for (const change of [
    { number: 8 },
    { state: 'closed' },
    { base: 'other/repo' },
    { repo: 'other/repo' },
    { repo: null },
    { branch: 'main' },
    { branch: 'factory-data' },
    { sha: 'a'.repeat(40) },
  ])
    assert.throws(() => resolveSource(repo, { pr: 7 }, get({ ...pr, ...change })))
  assert.throws(
    () => resolveSource(repo, { pr: 7, branch: 'previous' }, get()),
    /pr_branch_changed/,
  )
  for (const change of [{ ref: 'refs/tags/' + branch }, { type: 'tag' }, { sha: 'abcdef' }])
    assert.throws(
      () => resolveSource(repo, { branch }, get(pr, { ...ref, ...change })),
      /unknown_head/,
    )
})

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mobile-target-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const id = 'c'.repeat(24)
  const config = { platform: 'macos', install: 'fixture' }
  const env = {
    id: randomUUID(),
    name: 'mobile-check-' + id,
    owner: 'personal',
    repos: [{ url: repoUrl }],
    environmentJson: config,
  }
  const now = Math.floor(Date.now() / 1000)
  const job = {
    id,
    sha,
    os: 'ios',
    suite: 'checks',
    profile: { kind: 'expo', repo },
    admitUntil: now + 120,
    deadline: now + 300,
  }
  const state = {
    job,
    env: env.id,
    owner: 'fixture',
    name: env.name,
    installHash: sha256(config.install),
    target: { pr: 7, branch },
  }
  const auto = {
    id: 'bld-automatic',
    environmentId: env.id,
    draft: false,
    trigger: 'CONFIG_CHANGE',
    status: 'IN_PROGRESS',
  }
  const draft = {
    id: 'bld-manual123',
    environmentId: env.id,
    draft: true,
    trigger: 'MANUAL',
    source: 'API',
    status: 'SUCCEEDED',
    requestedRefs: [{ repoUrl, ref: branch }],
    repoCommits: [{ repoUrl, commitSha: sha }],
  }
  const events = [{ step: 'source', sha }, { step: 'check_docs' }, { step: 'complete' }]
  const items = [auto]
  const posts = []
  const logs = []
  async function api(route, body) {
    if (body) {
      posts.push(body)
      return draft
    }
    if (route === '/' + env.id) return env
    if (route.endsWith('/builds?limit=10')) return { items }
    assert.equal(route, '/' + env.id + '/builds/' + draft.id + '/logs')
    logs.push(route)
    return {
      complete: true,
      text: events
        .map((e) => 'GMT1 ' + id + ' ' + JSON.stringify({ code: 'ok', rc: 0, seconds: 1, ...e }))
        .join('\n'),
    }
  }
  return {
    auto,
    draft,
    dir,
    events,
    items,
    logs,
    posts,
    state,
    api,
    read: () => status({ owner: state.owner, api }, dir, state),
  }
}

test('a default snapshot never supplies branch evidence or races a draft', async (t) => {
  const f = fixture(t)
  assert.equal((await f.read()).phase, 'preparing_environment')
  await assert.rejects(triggerOnce(f.api, f.dir, f.state), /environment_preparing/)
  f.auto.status = 'SUCCEEDED'
  assert.equal((await f.read()).phase, 'needs_trigger')
  assert.deepEqual(f.logs, [])
  await triggerOnce(f.api, f.dir, f.state)
  assert.deepEqual(f.posts, [{ draft: true, refs: [{ repoUrl, ref: branch }] }])
  assert.equal((await f.read()).phase, 'waiting')
  f.items.unshift(f.draft)
  assert.equal((await f.read()).verified, true)
  f.draft.repoCommits[0].commitSha = 'e'.repeat(40)
  await assert.rejects(f.read(), /build_sha_mismatch/)
  f.draft.repoCommits = []
  assert.equal((await f.read()).verified, false)
  f.draft.repoCommits = [{ repoUrl, commitSha: sha }]
  f.events[0].sha = 'd'.repeat(40)
  assert.equal((await f.read()).verified, false)
})

test('a lost draft response permits lookup and blocks resubmission', async (t) => {
  const f = fixture(t)
  f.auto.status = 'FAILED'
  await assert.rejects(
    triggerOnce(
      async (route, body) => {
        const reply = await f.api(route, body)
        if (body) throw new Error('timeout')
        return reply
      },
      f.dir,
      f.state,
    ),
    /timeout/,
  )
  await assert.rejects(triggerOnce(f.api, f.dir, f.state), /request_already_attempted/)
  assert.equal(f.posts.length, 1)
  f.items.push(f.draft)
  assert.equal((await f.read()).verified, true)
})

test('reject incomplete lists, extra drafts and mismatched refs', (t) => {
  const { draft, state } = fixture(t)
  assert.throws(() => selectBuild({ items: [], nextCursor: 'more' }, state, false))
  assert.throws(() => selectBuild({ items: [draft, draft] }, state, true))
  assert.throws(() => selectBuild({ items: [draft] }, state, false))
  for (const change of [
    { draft: false },
    { environmentId: randomUUID() },
    { source: 'WEBSITE' },
    { source: undefined },
    { requestedRefs: [] },
    { requestedRefs: [{ repoUrl, ref: 'other' }] },
    { requestedRefs: [{ repoUrl: 'other/project', ref: branch }] },
  ])
    assert.throws(() => selectBuild({ items: [{ ...draft, ...change }] }, state, true))
  delete state.target
  assert.deepEqual(draftRequest(state), { draft: true })
  assert.throws(() => selectBuild({ items: [draft] }, state, true), /unexpected_build_refs/)
})

test('a skipped draft exits without logs or preview secrets', async (t) => {
  const f = fixture(t)
  f.items.splice(0, 1, f.draft)
  f.state.build = f.draft.id
  Object.assign(f.draft, { status: 'SKIPPED', requestedRefs: [], repoCommits: [] })
  const files = ['keys', 'ticket', 'approve', 'live'].map((n) => path.join(f.dir, n))
  for (const file of files) fs.writeFileSync(file, 'fixture')
  const result = await f.read()
  assert.equal(result.phase, 'SKIPPED')
  assert.ok(terminal(result.phase))
  assert.equal(result.verified, false)
  assert.equal(result.requestedRefConfirmed, false)
  assert.equal(result.previewAvailable, false)
  assert.deepEqual(f.logs, [])
  assert.ok(files.every((file) => !fs.existsSync(file)))
})

test('a remote head alone cannot verify a workspace run', async (t) => {
  const f = fixture(t)
  const tree = 'e'.repeat(40)
  const digest = 'b'.repeat(64)
  f.items.push(f.draft)
  f.state.build = f.draft.id
  f.state.job.workspace = { tree, digest }
  assert.equal((await f.read()).verified, false)
  f.events.unshift({ step: 'workspace_tree', sha: tree, digest })
  const r = await f.read()
  assert.ok(r.verified && r.workspaceConfirmed && r.baseConfirmed)
  f.events[0].digest = 'a'.repeat(64)
  assert.equal((await f.read()).sourceConfirmed, false)
  f.events[0].digest = digest
  f.events[0].sha = sha
  assert.equal((await f.read()).verified, false)
  f.events[0].sha = tree
  f.events.unshift(f.events[0])
  assert.equal((await f.read()).verified, false)
})
