import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { verifyEnvironmentRead } from '../skills/grok-mobile-testing/scripts/mobile.mjs'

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
