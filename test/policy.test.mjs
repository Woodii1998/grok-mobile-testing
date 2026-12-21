import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import crypto from 'node:crypto'
import { profile, account, authorize, sha256 } from '../skills/grok-mobile-testing/scripts/policy.mjs'
import { parsePage, bootstrap, validatePlan } from '../skills/grok-mobile-testing/scripts/mobile.mjs'
import { browserAllowed, ticket, forwardHeaders } from '../skills/grok-mobile-testing/scripts/preview.mjs'
const sample = (kind) =>
  JSON.parse(
    fs.readFileSync(
      new URL('../skills/grok-mobile-testing/references/' + kind + '.json', import.meta.url),
    ),
  )
const p = sample('native')
const ref = 'a'.repeat(40)
const id = 'd'.repeat(24)

test('typed profiles and independent repository selection', () => {
  for (const kind of ['native', 'expo']) {
    const v = sample(kind)
    assert.deepEqual(profile(v, v.repo), v)
    assert.throws(() => profile(v, 'example-org/different'))
  }
  for (const x of [
    { ...p, cmd: 'extra' },
    { ...p, repo: '../escape' },
    { ...p, app: 'a.b;cmd' },
    { ...p, ios: { ...p.ios, scheme: '-option' } },
    { ...p, ios: { ...p.ios, dir: '../ios' } },
    { ...p, android: { ...p.android, tasks: [':app:publish'] } },
    { ...p, android: { ...p.android, apk: '../../x.apk' } },
    { ...p, android: { ...p.android, channelScript: 'scripts/custom.mjs' } },
    { ...p, android: { ...p.android, ndk: '27.1.12297006\n' } },
  ])
    assert.throws(() => profile(x, p.repo))
})
test('identity, credit and environment boundaries', () => {
  const who = 'me@example.invalid',
    me = { userEmail: who, userId: 1 }
  const u = { status: 'ok', plan: 'Ultra', usedPercent: 1, payAsYouGo: { mode: 'disabled' } }
  assert.equal(account(who, me, u).overage, false)
  assert.throws(() => account('other', me, u))
  for (const delta of [
    { payAsYouGo: null },
    { partialFailure: true },
    { usedPercent: NaN },
    { usedPercent: 90 },
    { plan: 'other' },
  ])
    assert.throws(() => account(who, me, { ...u, ...delta }))
  const e = {
    id: crypto.randomUUID(),
    owner: 'personal',
    repos: [{ url: 'https://github.com/' + p.repo }],
  }
  authorize(e, p.repo)
  assert.throws(() => authorize(e, 'other/repo'))
  assert.throws(() => authorize({ ...e, owner: 'team' }, p.repo))
  assert.throws(() => authorize({ ...e, repos: e.repos.concat(e.repos) }, p.repo))
})
test('reject unpinned or incompatible jobs', () => {
  validatePlan(p, ref, 'ios', 'tests', 'view')
  for (const args of [
    ['main', 'ios', 'tests', 'view'],
    [ref, 'web', 'tests', 'view'],
    [ref, 'ios', 'jest', 'batch'],
    [ref, 'ios', 'smoke', 'refresh'],
    [ref, 'ios', 'core', 'view'],
  ])
    assert.throws(() => validatePlan(p, ...args))
  assert.throws(() => bootstrap({}, 'main'))
  const cmd = bootstrap({ profile: p, sha: ref }, ref)
  assert.ok(cmd.startsWith('python3 -I -c '))
  assert.ok(!cmd.includes(p.repo))
})
test('log filtering, unrelated jobs and invalid results', () => {
  const x = { step: 'source', rc: 0, code: 'ok', seconds: 1, sha: ref }
  const result = parsePage(
    'junk\nGMT1 other {}\nGMT1 ' + id + ' ' + JSON.stringify({ ...x, log: 'discard me' }),
    id,
  )
  assert.deepEqual(result.events, [x])
  assert.throws(() => parsePage('GMT1 ' + id + ' {"step":"bad!"}', id))
})
test('browser origin, method, cookie and proxy restrictions', () => {
  const host = 'sample.localhost:40000',
    cookie = 'e'.repeat(64),
    digest = sha256(cookie)
  const req = { method: 'GET', url: '/', headers: { host, cookie: 'mobile=' + cookie } }
  assert.ok(browserAllowed(req, host, digest))
  for (const h of [
    { host: 'other' },
    { cookie: '' },
    { origin: 'null' },
    { upgrade: 'websocket' },
    { 'sec-fetch-site': 'cross-site' },
  ])
    assert.ok(!browserAllowed({ ...req, headers: { ...req.headers, ...h } }, host, digest))
  assert.ok(!browserAllowed({ ...req, method: 'POST' }, host, digest))
  assert.ok(!browserAllowed({ ...req, url: '//other' }, host, digest))
  assert.ok(
    browserAllowed(
      { ...req, headers: { ...req.headers, upgrade: 'websocket', origin: 'http://' + host } },
      host,
      digest,
    ),
  )
  assert.deepEqual(forwardHeaders({ ...req.headers, authorization: 'discard' }, 'loopback'), {
    host: 'loopback',
    origin: 'http://loopback',
  })
})
test('sealed metadata is scoped to a live run and expected host', () => {
  const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 3072 })
  const deadline = Math.floor(Date.now() / 1000) + 100
  const payload = {
    host: 'example.trycloudflare.com',
    pub: 'AAAAC3NzaC1lZDI1NTE5AAAAI' + 'a'.repeat(43),
    id,
    until: deadline,
  }
  const open = (data) =>
    ticket(
      crypto
        .publicEncrypt(
          { key: keys.publicKey, oaepHash: 'sha256' },
          Buffer.from(JSON.stringify({ ...payload, ...data })),
        )
        .toString('base64'),
      keys.privateKey,
      { id, deadline },
    )
  assert.deepEqual(open({}), payload)
  for (const change of [
    { until: 0 },
    { until: deadline + 1 },
    { id: 'other' },
    { host: 'localhost' },
    { host: 'example.trycloudflare.com.invalid' },
  ])
    assert.throws(() => open(change))
})

test('manual trigger rejects duplicate and ambiguous submissions', async () => {
  const { triggerOnce } = await import('../skills/grok-mobile-testing/scripts/mobile.mjs')
  const os = await import('node:os')
  const dir = fs.mkdtempSync(os.tmpdir() + '/mobile-test-')
  const state = { env: crypto.randomUUID(), job: { id, admitUntil: Date.now() / 1000 + 60 } }
  let submitted = 0
  try {
    await assert.rejects(
      triggerOnce(async () => ({ items: [{}] }), dir, state),
      /already_exists/,
    )
    const api = async (_, body) => {
      if (!body) return { items: [] }
      submitted++
      assert.deepEqual(body, { draft: true })
      throw new Error('transport')
    }
    await assert.rejects(triggerOnce(api, dir, state), /transport/)
    await assert.rejects(triggerOnce(api, dir, state), /already_attempted/)
    assert.equal(submitted, 1)
  } finally {
    fs.rmSync(dir, { recursive: true })
  }
})

test('a project configuration cannot supply an SDK answer', async () => {
  const { sdkInput } = await import('../skills/grok-mobile-testing/scripts/mobile.mjs')
  const job = {
    os: 'android',
    profile: p,
    sha: ref,
    suite: 'tests',
    deadline: Math.floor(Date.now() / 1000) + 60,
  }
  assert.throws(() => profile({ ...p, sdkInput: {} }, p.repo))
  assert.throws(() =>
    sdkInput({ repo: p.repo, sha: ref, until: job.deadline, answer: 'y', digest: 'a'.repeat(64) }, job),
  )
  assert.throws(() => sdkInput({}, job))
})
