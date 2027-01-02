import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { credentialFile, kit } from '../skills/grok-mobile-testing/scripts/runtime.mjs'
import { login, session, verifyEnvironmentRead } from '../skills/grok-mobile-testing/scripts/mobile.mjs'
import { androidBase, batchPollMs, imageAdmission, license, permission, recurringInput } from '../skills/grok-mobile-testing/scripts/android.mjs'
import { sha256 } from '../skills/grok-mobile-testing/scripts/policy.mjs'

const repo = 'example-org/orbit'
const id = randomUUID()
const env = { id, owner: 'personal', repos: [{ url: 'https://github.com/' + repo }] }

test('preflight checks only the selected environment and its Build list without writes', async () => {
  for (const items of [[], [{ environmentId: id }]]) {
    const calls = []
    const read = async (...args) => {
      calls.push(args)
      return calls.length === 1 ? env : { items }
    }
    assert.equal(await verifyEnvironmentRead(read, repo, id), undefined)
    assert.deepEqual(calls, [['/' + id], ['/' + id + '/builds?limit=1']])
  }
})

test('untrusted ID, owner, repository or mismatched response blocks the next read', async () => {
  await assert.rejects(verifyEnvironmentRead(assert.fail, repo, '../other'), /invalid_environment_id/)
  for (const patch of [
    { id: randomUUID() },
    { owner: 'team' },
    { repos: [{ url: 'https://github.com/example-org/other' }] },
    { repos: env.repos.concat(env.repos) },
  ]) {
    let count = 0
    const read = async () => {
      count++
      return { ...env, ...patch }
    }
    await assert.rejects(verifyEnvironmentRead(read, repo, id), /environment_mismatch/)
    assert.equal(count, 1)
  }
})

test('identity success cannot hide denied, malformed or cross-environment Build reads', async () => {
  for (const page of [null, {}, { items: [null] }, { items: [{ environmentId: randomUUID() }] }]) {
    const read = async (url) => (url === '/' + id ? env : page)
    await assert.rejects(verifyEnvironmentRead(read, repo, id), /invalid_build_list/)
  }
  const denied = async (url) => {
    if (url === '/' + id) return env
    throw new Error('environment_api_403')
  }
  await assert.rejects(verifyEnvironmentRead(denied, repo, id), /environment_api_403/)
})

function sdkFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mobile-auth-'))
  const file = path.join(dir, 'sdk.json')
  const previous = process.env.MOBILE_SDK_STORE
  process.env.MOBILE_SDK_STORE = file
  t.after(() => {
    if (previous === undefined) delete process.env.MOBILE_SDK_STORE
    else process.env.MOBILE_SDK_STORE = previous
    fs.rmSync(dir, { recursive: true, force: true })
  })
  const requests = []
  const sdk = {
    FileCredentialStore: class {
      constructor(location) {
        assert.equal(location, file)
        this.path = location
      }
      async load() {
        return sdk.saved
      }
    },
    Cursor: {
      me: async ({ apiKey }) => {
        assert.equal(apiKey, 'fixture')
        return { userId: 'user' }
      },
      auth: {
        login: async ({ apiKeyTtlMs, store, openBrowser }) => {
          assert.ok(store instanceof sdk.FileCredentialStore)
          assert.equal(openBrowser, false)
          requests.push(apiKeyTtlMs)
          sdk.saved = { apiKey: 'fixture', apiKeyExpiresAtMs: Date.now() + apiKeyTtlMs }
          return sdk.saved
        },
      },
    },
  }
  return { dir, file, sdk, requests }
}

test('explicit login requests 180 days and reuses its private store without exposing credentials', async (t) => {
  const { sdk, requests } = sdkFixture(t)
  await assert.rejects(session(true, sdk), /sdk_login_required/)
  assert.deepEqual(requests, [])
  const first = await login(sdk)
  const expected = { signedIn: true, reused: false, sdkExpiresAtMs: sdk.saved.apiKeyExpiresAtMs }
  assert.deepEqual(first, expected)
  assert.deepEqual(await login(sdk), { ...expected, reused: true })
  assert.deepEqual(requests, [180 * 24 * 60 * 60 * 1000])
})

test('expired and revoked keys need login, transient failures never replace the stored key', async (t) => {
  const { sdk, requests } = sdkFixture(t)
  for (const apiKeyExpiresAtMs of [0, Date.now() - 1, Date.now() + 10000]) {
    sdk.saved = { apiKey: 'expired', apiKeyExpiresAtMs }
    await assert.rejects(session(true, sdk), /sdk_login_required/)
  }
  assert.equal((await login(sdk)).reused, false)
  sdk.Cursor.me = async () => {
    throw Object.assign(new Error('private'), { status: 503 })
  }
  await assert.rejects(login(sdk), /sdk_identity_check_failed/)
  assert.equal(requests.length, 1)
  sdk.Cursor.me = async () => {
    throw Object.assign(new Error('private'), { code: 'unauthenticated' })
  }
  await assert.rejects(session(false, sdk), /sdk_login_required/)
  assert.equal(requests.length, 1)
  assert.equal((await login(sdk)).reused, false)
  assert.equal(requests.length, 2)
})

test('credential path rejects checkouts, linked files, relative and shared paths before SDK access', (t) => {
  const { dir, file } = sdkFixture(t)
  const reject = (value) => assert.throws(() => credentialFile(value), /unsafe_sdk_store/)
  assert.equal(credentialFile(), file)
  reject('relative.json')
  fs.chmodSync(dir, 0o755)
  reject(file)
  fs.chmodSync(dir, 0o700)
  fs.writeFileSync(file, 'fixture')
  fs.chmodSync(file, 0o644)
  reject(file)
  fs.chmodSync(file, 0o600)
  assert.equal(credentialFile(), file)
  const alias = path.join(dir, 'alias')
  fs.symlinkSync(file, alias)
  reject(alias)
  fs.unlinkSync(alias)
  fs.linkSync(file, alias)
  reject(file)
  fs.unlinkSync(alias)
  fs.writeFileSync(path.join(dir, '.git'), 'gitdir: elsewhere')
  reject(file)
})

test('login never overwrites an existing file the SDK did not recognize', async (t) => {
  const { sdk, file, requests } = sdkFixture(t)
  fs.writeFileSync(file, 'unrelated', { mode: 0o600 })
  await assert.rejects(login(sdk), /invalid_sdk_store/)
  assert.deepEqual(requests, [])
  assert.equal(fs.readFileSync(file, 'utf8'), 'unrelated')
})


test('owner decision survives worktrees but cannot cross account, license, repo or test scope', (t) => {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'mobile-approval-'))
  t.after(() => fs.rmSync(state, { recursive: true, force: true }))
  const owner = 'a'.repeat(64)
  const job = { os: 'android', suite: 'tests', profile: { repo }, sha: 'b'.repeat(40),
    deadline: Math.floor(Date.now() / 1000) + 4000 }
  const input = (patch = {}, account = owner) => recurringInput({ ...job, ...patch }, account, state)
  assert.equal(input(), undefined)
  assert.throws(() => permission(repo, owner, 'allow', 'a'.repeat(64), state), /license_required/)
  assert.equal(permission(repo, owner, 'allow', license, state), true)
  assert.equal(input().sha, job.sha)
  assert.ok(input().until <= Date.now() / 1000 + 3600)
  assert.equal(input({ suite: 'full', sha: 'e'.repeat(40) }).sha, 'e'.repeat(40))
  assert.equal(input({ profile: { repo: 'example-org/other' } }), undefined)
  assert.equal(input({}, 'b'.repeat(64)), undefined)
  for (const patch of [{ os: 'ios' }, { suite: 'core' }, { suite: 'regression' }])
    assert.equal(input(patch), undefined)
  const file = path.join(state, 'android', sha256(repo) + '.json')
  assert.equal(fs.statSync(file).mode & 0o777, 0o600)
  fs.chmodSync(file, 0o644)
  assert.throws(() => input(), /unsafe_sdk_store/)
  fs.chmodSync(file, 0o600)
  fs.writeFileSync(file, JSON.stringify({ schema: 1, owner, repo, digest: 'd'.repeat(64) }))
  assert.equal(input(), undefined)
  permission(repo, owner, 'allow', license, state)
  permission(repo, undefined, 'revoke', undefined, state)
  assert.equal(input(), undefined)
})

test('only a byte-identical recipe at the selected remote SHA enables the image', () => {
  const ref = 'c'.repeat(40)
  const ndk = '27.1.12297006'
  const file = fs.readFileSync(path.join(kit, 'references/android/Dockerfile'))
  const run = (_, args) => {
    assert.ok(args[1].endsWith('/Dockerfile?ref=' + ref))
    return JSON.stringify({ type: 'file', encoding: 'base64', content: file.toString('base64') })
  }
  const image = androidBase(repo, ref, ndk, run)
  assert.equal(image.digest, sha256(file))
  assert.deepEqual(Object.keys(image.build).sort(), ['context', 'dockerfile'])
  assert.match(file.toString(), /FROM .*@sha256:[a-f0-9]{64}/)
  assert.doesNotMatch(file.toString(), /COPY|^ADD |sdkInput|answer|--licenses|token|apiKey/im)
  assert.throws(() => androidBase(repo, 'main', ndk, run))
  assert.throws(() => androidBase(repo, ref, ndk, () => JSON.stringify({
    type: 'file', encoding: 'base64', content: 'ZmFrZQ==',
  })), /android_recipe_mismatch/)
  assert.equal(androidBase(repo, ref, '28.1.12345678', assert.fail), undefined)
  assert.equal(androidBase(repo, ref, ndk, () => {
    throw Object.assign(new Error(), { safe: 'local_gh_failed' })
  }), undefined)
})

test('only a managed Android image can wait for export without extending job or reply', () => {
  const job = {
    os: 'android', suite: 'smoke', androidManaged: true, androidImage: true,
    admitUntil: 1500, sdkInput: { until: 3600 }, deadline: 4500,
  }
  const before = structuredClone(job)
  assert.equal(imageAdmission(job), 2400)
  assert.equal(imageAdmission({ ...job, sdkInput: { until: 1900 } }), 1900)
  assert.equal(imageAdmission({ ...job, deadline: 4200 }), 2100)
  for (const patch of [{ os: 'ios' }, { suite: 'core' }, { androidManaged: false }, { androidImage: false }])
    assert.throws(() => imageAdmission({ ...job, ...patch }), /invalid_android_base/)
  assert.deepEqual(job, before)
})

test('slow polling is limited to active, read-only managed batches away from expiry', () => {
  const job = {
    os: 'android', suite: 'full', androidManaged: true, preview: 'batch',
    deadline: Date.now() / 1000 + 3600,
  }
  assert.equal(batchPollMs(job, 'IN_PROGRESS'), 60000)
  assert.equal(batchPollMs(job, 'waiting'), 15000)
  for (const patch of [{ workspace: {} }, { preview: 'view' }, { androidManaged: false },
    { os: 'ios' }, { deadline: Date.now() / 1000 + 30 }])
    assert.equal(batchPollMs({ ...job, ...patch }, 'IN_PROGRESS'), 15000)
})
