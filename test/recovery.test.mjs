import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { generateKeyPairSync, publicEncrypt, randomUUID } from 'node:crypto'
import { imageConfig } from '../skills/grok-mobile-testing/scripts/android.mjs'
import { sha256 } from '../skills/grok-mobile-testing/scripts/policy.mjs'
import { status, submitEnvironment } from '../skills/grok-mobile-testing/scripts/mobile.mjs'

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-recovery-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const id = 'a'.repeat(24)
  const name = 'mobile-check-' + id
  const repo = 'example-org/orbit'
  const url = 'https://github.com/' + repo
  const config = { platform: 'macos', install: 'fixture' }
  const env = { id: randomUUID(), name, owner: 'personal', repos: [{ url }], environmentJson: config }
  const entry = { publicId: env.id, name, scope: 'PERSONAL', repos: [url] }
  const now = Math.floor(Date.now() / 1000)
  const record = {
    job: { id, profile: { repo }, os: 'ios', admitUntil: now + 60, deadline: now + 120 },
    name,
    owner: 'fixture-owner',
    installHash: sha256(config.install),
  }
  const calls = []
  const submissions = []
  const state = () => JSON.parse(fs.readFileSync(path.join(dir, 'state')))
  const keys = path.join(dir, 'keys')
  fs.writeFileSync(keys, 'private fixture', { mode: 0o600 })
  const s = {
    owner: record.owner,
    environments: (requested) => {
      assert.equal(requested, repo)
      return [{ ...entry, name: name + '-other' }, entry]
    },
    async api(route, body) {
      calls.push([route, body ? 'POST' : 'GET'])
      if (route === '') {
        submissions.push({ body, saved: state() })
        throw new Error('response lost')
      }
      if (route === '/' + env.id) return env
      if (route === '/' + env.id + '/builds?limit=10') return { items: [] }
      assert.fail('unexpected request')
    },
  }
  return {
    dir,
    s,
    record,
    env,
    entry,
    calls,
    submissions,
    keys,
    state,
    submit: () => submitEnvironment(s, dir, record, config),
  }
}

test('lost create response preserves keys and recovers the original environment once', async (t) => {
  const f = fixture(t)
  await assert.rejects(f.submit, /create_unconfirmed_use_resume/)
  assert.deepEqual(f.submissions[0].saved, f.record)
  assert.equal(f.submissions[0].body.name, f.record.name)
  assert.equal(f.state().env, undefined)
  const result = await status(f.s, f.dir, f.state())
  assert.equal(result.phase, 'needs_trigger')
  assert.equal(f.state().env, f.env.id)
  f.s.environments = () => assert.fail('bound runs must not search by name again')
  await status(f.s, f.dir, f.state())
  assert.equal(fs.readFileSync(f.keys, 'utf8'), 'private fixture')
  assert.deepEqual(
    f.calls.map(([, method]) => method),
    ['POST', 'GET', 'GET', 'GET', 'GET'],
  )
})

test('an invalid reply cannot bind a run or discard keys', async (t) => {
  const f = fixture(t)
  f.s.api = async () => ({ id: f.env.id, name: 'other' })
  await assert.rejects(f.submit, /create_unconfirmed_use_resume/)
  assert.equal(f.state().env, undefined)
  assert.ok(fs.existsSync(f.keys))
})

test('no match, duplicates, wrong account and malformed entries cannot reach the API', async (t) => {
  const f = fixture(t)
  await assert.rejects(f.submit, /create_unconfirmed_use_resume/)
  for (const entries of [
    [],
    [f.entry, { ...f.entry, publicId: randomUUID() }],
    [{ ...f.entry, name: f.entry.name + 'x' }],
    [{ ...f.entry, repos: ['other/project'] }],
    [{ ...f.entry, repos: [...f.entry.repos, 'other/project'] }],
    [{ ...f.entry, scope: 'TEAM' }],
    [{ ...f.entry, publicId: 'invalid' }],
  ]) {
    const s = { ...f.s, environments: () => entries }
    await assert.rejects(status(s, f.dir, f.state()), /environment_not_/)
  }
  await assert.rejects(status({ ...f.s, owner: 'other' }, f.dir, f.state()), /wrong_owner/)
  assert.equal(f.calls.length, 1)
  assert.equal(f.state().env, undefined)
  assert.ok(fs.existsSync(f.keys))
})

test('the SDK must independently confirm the exact environment before saving its ID', async (t) => {
  const f = fixture(t)
  await assert.rejects(f.submit, /create_unconfirmed_use_resume/)
  for (const change of [
    { id: randomUUID() },
    { name: 'other' },
    { repos: [{ url: 'other/project' }] },
    { owner: 'team' },
    { repoFile: 'external' },
    { environmentJson: { platform: 'macos', install: 'changed' } },
    { environmentJson: { virtualization: 'nested', install: 'fixture' } },
  ]) {
    const s = { ...f.s, api: async () => ({ ...f.env, ...change }) }
    await assert.rejects(status(s, f.dir, f.state()), /environment/)
    assert.equal(f.state().env, undefined)
  }
  assert.ok(fs.existsSync(f.keys))
})

test('stopped, closed and already requested jobs never prompt for another trigger', async (t) => {
  const f = fixture(t)
  f.s.api = async (route) => (route === '' || route === '/' + f.env.id ? f.env : { items: [] })
  await f.submit()
  const state = f.state()
  assert.equal(state.env, f.env.id)
  fs.writeFileSync(path.join(f.dir, 'trigger'), 'requested')
  assert.equal((await status(f.s, f.dir, state)).phase, 'waiting')
  fs.unlinkSync(path.join(f.dir, 'trigger'))
  state.job.admitUntil = 0
  assert.equal((await status(f.s, f.dir, state)).phase, 'admission_closed')
  fs.writeFileSync(path.join(f.dir, 'stop'), '1')
  assert.equal((await status(f.s, f.dir, state)).phase, 'stopped')
})

test('recovered native results need matching source, package, launch and test evidence', async (t) => {
  const f = fixture(t)
  const sha = 'b'.repeat(40)
  const digest = 'c'.repeat(64)
  Object.assign(f.record.job, { sha, suite: 'tests' })
  f.record.job.profile.kind = 'native'
  await assert.rejects(f.submit, /create_unconfirmed_use_resume/)
  const build = {
    id: 'bld-12345678',
    environmentId: f.env.id,
    status: 'SUCCEEDED',
    trigger: 'CONFIG_CHANGE',
    repoCommits: [{ repoUrl: f.entry.repos[0], commitSha: sha }],
  }
  const events = [
    { step: 'source', sha },
    { step: 'device', device: randomUUID() },
    { step: 'build' },
    { step: 'xctest' },
    { step: 'test_totals', tests: 2, skipped: 0, failures: 0 },
    { step: 'package', digest },
    { step: 'install' },
    { step: 'installed', digest },
    { step: 'launch' },
    { step: 'app', pid: 10 },
    { step: 'complete' },
  ]
  async function verify(rows) {
    const text = rows
      .map(
        (e) =>
          'GMT1 ' + f.record.job.id + ' ' + JSON.stringify({ code: 'ok', rc: 0, seconds: 1, ...e }),
      )
      .join('\n')
    f.s.api = async (route, body) => {
      assert.equal(body, undefined)
      if (route === '/' + f.env.id) return f.env
      if (route.endsWith('/logs')) return { text, complete: true }
      return { items: [build] }
    }
    return (await status(f.s, f.dir, f.state())).verified
  }
  assert.equal(await verify(events), true)
  assert.equal(fs.existsSync(f.keys), false)
  for (const e of events) assert.equal(await verify(events.filter((row) => row !== e)), false, e.step)
  for (const change of [{ tests: 0 }, { skipped: 2 }, { failures: 1 }])
    assert.equal(
      await verify(events.map((e) => (e.step === 'test_totals' ? { ...e, ...change } : e))),
      false,
    )
  assert.equal(
    await verify(events.map((e) => (e.step === 'installed' ? { ...e, digest: 'd'.repeat(64) } : e))),
    false,
  )
  build.repoCommits = []
  assert.equal(await verify(events), false)
})

test('a slow recovery cannot overwrite a later environment binding or build ID', async (t) => {
  const f = fixture(t)
  await assert.rejects(f.submit, /create_unconfirmed_use_resume/)
  const pending = f.state()
  const current = { ...pending, env: f.env.id, build: 'bld-12345678' }
  fs.writeFileSync(path.join(f.dir, 'state'), JSON.stringify(current))
  await status(f.s, f.dir, { ...pending })
  assert.deepEqual(f.state(), current)
  const other = { ...current, env: randomUUID() }
  fs.writeFileSync(path.join(f.dir, 'state'), JSON.stringify(other))
  await assert.rejects(status(f.s, f.dir, pending), /environment_binding_changed/)
  assert.deepEqual(f.state(), other)
})

test('a recovered Expo Android preview requires the same commit, Metro and JVM evidence', async (t) => {
  const f = fixture(t)
  const sha = 'b'.repeat(40)
  const digest = 'd'.repeat(64)
  const job = f.record.job
  Object.assign(job, { sha, suite: 'tests', os: 'android', preview: 'view' })
  Object.assign(job.profile, { kind: 'expo', android: { channelScript: 'scripts/channel.mjs' } })
  f.env.environmentJson = JSON.stringify({ virtualization: 'nested', install: 'fixture' })
  await assert.rejects(f.submit, /create_unconfirmed_use_resume/)
  const keys = generateKeyPairSync('rsa', { modulusLength: 3072 })
  fs.writeFileSync(
    f.keys,
    JSON.stringify({ box: keys.privateKey.export({ format: 'pem', type: 'pkcs8' }) }),
  )
  const ticket = publicEncrypt(
    { key: keys.publicKey, oaepHash: 'sha256' },
    Buffer.from(
      JSON.stringify({
        id: job.id,
        until: job.deadline,
        host: 'example.trycloudflare.com',
        pub: 'AAAAC3NzaC1lZDI1NTE5AAAAI' + 'a'.repeat(43),
      }),
    ),
  ).toString('base64')
  const refs = [{ repoUrl: f.entry.repos[0], commitSha: sha }]
  const build = {
    id: 'bld-12345678',
    environmentId: f.env.id,
    trigger: 'CONFIG_CHANGE',
    status: 'IN_PROGRESS',
    repoCommits: refs,
  }
  const events = {
    source: { sha },
    platform: {},
    device: { device: 'emulator-5554', abi: 'x86_64' },
    build: {},
    jvm: {},
    junit: { tests: 3, failures: 0, errors: 0, skipped: 0 },
    package: { digest },
    install: {},
    installed: { digest },
    metro: { pid: 12 },
    metro_source: { sha, pid: 12 },
    launch: {},
    app: { pid: 15 },
    open_bundle: {},
    mirror: { pid: 16 },
    reachable: { pid: 16 },
  }
  const prefix = 'GMT1 ' + job.id + ' '
  f.s.api = async (route, body) => {
    assert.equal(body, undefined)
    if (route === '/' + f.env.id) return f.env
    if (!route.endsWith('/logs')) return { items: [build] }
    const rows = Object.entries(events).map(
      ([step, data]) => prefix + JSON.stringify({ step, code: 'ok', rc: 0, seconds: 1, ...data }),
    )
    return { text: [...rows, prefix + 'ticket ' + ticket].join('\n'), complete: false }
  }
  const preview = async () => (await status(f.s, f.dir, f.state())).previewAvailable
  assert.equal(await preview(), true)
  const managed = f.state()
  managed.job.androidManaged = true
  const managedPreview = async () => (await status(f.s, f.dir, managed)).previewAvailable
  assert.equal(await managedPreview(), false)
  Object.assign(events, { stable_manifest: {}, verified_sdk: {}, sdk_fresh: {} })
  assert.equal(await managedPreview(), true)
  events.sdk_image = { digest }
  assert.equal(await managedPreview(), false)
  delete events.sdk_fresh
  assert.equal(await managedPreview(), false)
  managed.job.androidImage = true
  assert.equal(await managedPreview(), true)
  build.repoCommits = []
  assert.equal(await preview(), false)
  build.repoCommits = refs
  events.metro_source.pid++
  assert.equal(await preview(), false)
  events.metro_source.pid--
  events.junit.errors++
  assert.equal(await preview(), false)
  events.junit.errors--
  delete events.jvm
  assert.equal(await preview(), false)
})

test('native core preserves skip counts and distinguishes legacy, partial and complete coverage', async (t) => {
  const f = fixture(t)
  const sha = 'b'.repeat(40)
  Object.assign(f.record.job, { sha, suite: 'core' })
  f.record.job.profile.kind = 'native'
  await assert.rejects(f.submit, /create_unconfirmed_use_resume/)
  const build = {
    id: 'bld-12345678',
    environmentId: f.env.id,
    trigger: 'CONFIG_CHANGE',
    status: 'SUCCEEDED',
    repoCommits: [{ repoUrl: f.entry.repos[0], commitSha: sha }],
  }
  for (const skipped of [undefined, 1, 2, 0]) {
    const events = [
      { step: 'source', sha },
      { step: 'native_core' },
      { step: 'native_core_summary', tests: 2, skipped },
      ...(skipped ? [{ step: 'skip_input_unset', skipped, reason: 'private' }] : []),
      { step: 'complete' },
    ]
    f.s.api = async (route) => {
      if (route === '/' + f.env.id) return f.env
      if (!route.endsWith('/logs')) return { items: [build] }
      const text = events
        .map(
          (e) =>
            'GMT1 ' + f.record.job.id + ' ' + JSON.stringify({ code: 'ok', rc: 0, seconds: 0, ...e }),
        )
        .join('\n')
      return { text, complete: true }
    }
    const result = await status(f.s, f.dir, f.state())
    assert.equal(result.verified, skipped === 0)
    const stored = JSON.parse(fs.readFileSync(path.join(f.dir, 'result.json')))
    assert.equal(stored.events[2].skipped, skipped)
    if (skipped) assert.equal(stored.events[3].step, 'skip_input_unset')
    assert.ok(!JSON.stringify(stored).includes('private'))
  }
})

test('the exact Dockerfile and context are checked on recovery', async (t) => {
  const f = fixture(t)
  Object.assign(f.record.job, { os: 'android', androidImage: true })
  f.record.baseHash = 'a'.repeat(64)
  const config = { virtualization: 'nested', install: 'fixture', build: imageConfig }
  f.env.environmentJson = config
  await assert.rejects(f.submit, /create_unconfirmed_use_resume/)
  const saved = f.state()
  for (const change of [
    { image: 'replacement' },
    { snapshot: 'override' },
    { build: { ...imageConfig, context: '.' } },
    { build: { ...imageConfig, dockerfile: 'other' } },
    { build: { ...imageConfig, dockerfileContents: 'FROM scratch' } },
    { baseInstall: 'unreviewed' },
    { build: null },
  ]) {
    f.env.environmentJson = { ...config, ...change }
    await assert.rejects(status(f.s, f.dir, saved), /environment_changed/)
  }
  f.env.environmentJson = config
  assert.equal((await status(f.s, f.dir, saved)).phase, 'needs_trigger')
})

async function imageFailureFixture(t) {
  const f = fixture(t)
  const sha = 'b'.repeat(40)
  Object.assign(f.record.job, { sha, os: 'android', suite: 'tests', androidImage: true })
  f.record.baseHash = 'a'.repeat(64)
  f.env.environmentJson = { virtualization: 'nested', install: 'fixture', build: imageConfig }
  await assert.rejects(f.submit, /create_unconfirmed_use_resume/)
  const build = {
    id: 'bld-12345678', environmentId: f.env.id, trigger: 'CONFIG_CHANGE',
    status: 'FAILED', failure: { type: 'TERMINAL_FAILURE' },
    repoCommits: [{ repoUrl: f.entry.repos[0], commitSha: sha }],
  }
  const event = 'GMT1 ' + f.record.job.id + ' ' + JSON.stringify({
    step: 'source', sha, code: 'ok', rc: 0, seconds: 1,
  })
  const query = async (...pages) => {
    f.s.api = async (route, body) => {
      assert.equal(body, undefined)
      if (route === '/' + f.env.id) return f.env
      if (!route.includes('/logs')) return { items: [build] }
      const page = pages.shift()
      assert.ok(page, 'unexpected log request')
      if (page instanceof Error) throw page
      return page
    }
    return status(f.s, f.dir, f.state())
  }
  return { build, event, query }
}

const pullError = 'ERROR: failed to solve: failed to resolve source metadata for example'
test('image fallback requires a confirmed end of log, including multi-page reads', async (t) => {
  const { query, event } = await imageFailureFixture(t)
  const more = { text: pullError, complete: false, nextCursor: 'one' }
  for (const pages of [
    [{ text: '', complete: false, nextCursor: 'wait' }],
    [{ text: pullError, complete: 'true' }],
    [{ complete: true }],
    [more, more],
    [...Array.from({ length: 12 }, (_, i) => ({ ...more, nextCursor: String(i) })),
     { text: event, complete: true }],
  ]) {
    assert.equal((await query(...pages)).logsComplete, false)
  }
  const done = await query(more, { text: 'done', complete: true, nextCursor: 'end' })
  assert.equal(done.logsComplete, true)
  assert.equal(done.workerEventSeen, false)
  assert.equal(done.infrastructureFailure, true)
})

test('previous worker output survives a lost page and an empty result after reconnect', async (t) => {
  const { query, build, event } = await imageFailureFixture(t)
  build.status = 'IN_PROGRESS'
  await assert.rejects(query({ text: event, complete: false, nextCursor: 'two' }, new Error('offline')))
  build.status = 'FAILED'
  const result = await query({ text: pullError, complete: true })
  assert.deepEqual(result.events, [])
  assert.equal(result.workerEventSeen, true)
  assert.equal(result.logsComplete, true)
})

test('generic terminal, install, permission and unknown failures never authorize a cold retry', async (t) => {
  const { query, build } = await imageFailureFixture(t)
  for (const [failure, text] of [
    [{ type: 'TERMINAL_FAILURE' }, 'error'],
    [{ type: 'TERMINAL_FAILURE' }, 'ERROR: failed to solve: process "sdkmanager" did not complete'],
    [{ type: 'INSTALL_FAILED' }, pullError],
    [{ type: 'TERMINAL_FAILURE', code: 'snapshot_installation_missing' }, pullError],
    [{ type: 'TERMINAL_FAILURE', code: 'new_code' }, pullError],
  ]) {
    build.failure = failure
    assert.equal((await query({ text, complete: true })).infrastructureFailure, undefined)
  }
  build.failure = { type: 'TERMINAL_FAILURE', code: 'dockerfile_contents_not_enabled' }
  assert.equal((await query({ text: '', complete: true })).infrastructureFailure, true)
})
