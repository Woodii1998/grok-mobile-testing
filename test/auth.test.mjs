import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { credentialFile } from '../skills/grok-mobile-testing/scripts/runtime.mjs'
import { login, session, verifyEnvironmentRead } from '../skills/grok-mobile-testing/scripts/mobile.mjs'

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
