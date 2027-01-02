import fs from 'node:fs'
import path from 'node:path'
import http from 'node:http'
import crypto from 'node:crypto'
import { pathToFileURL } from 'node:url'
import {
  check,
  sha256,
  sha,
  uuid,
  runId,
  profile,
  account,
  identity,
  authorize,
  github,
  event,
  validateSuite,
} from './policy.mjs'
import {
  kit, root, secure, credentialFile, dependencies, local, load, setup, save, read,
} from './runtime.mjs'
import {
  androidBase, batchPollMs, deviceSuite, imageAdmission, imageConfig, license, permission, recurringInput,
} from './android.mjs'
import { snapshot } from './workspace.mjs'
import { ticket, serve, upload } from './preview.mjs'
import { options, resolveSource, draftRequest, selectBuild, terminal } from './targets.mjs'

const output = (x) => console.log(JSON.stringify(x))
const project = 'Woodii1998/grok-mobile-testing'
const wait = (ms) => new Promise((r) => setTimeout(r, ms))
const loginTtlMs = 180 * 24 * 60 * 60 * 1000

function personalEnvironments(repo) {
  const { personalEnvironments } = JSON.parse(
    local('grok', ['env', 'get', 'https://github.com/' + repo]),
  )
  check(Array.isArray(personalEnvironments), 'invalid_environment_list')
  return personalEnvironments
}
function matchesRepo(e, repo) {
  return (
    e?.scope === 'PERSONAL' &&
    typeof e.publicId === 'string' &&
    uuid.test(e.publicId) &&
    Array.isArray(e.repos) &&
    e.repos.length === 1 &&
    github(e.repos[0]) === repo
  )
}
export function inspectCLI(repo) {
  const usage = JSON.parse(local('grok', ['usage', '--json']))
  const usable = personalEnvironments(repo).filter((e) => matchesRepo(e, repo))
  const envs = usable.map((e) => {
    const c =
      typeof e.environmentJson === 'string' ? JSON.parse(e.environmentJson) : e.environmentJson
    return {
      id: e.publicId,
      platform:
        c?.platform === 'macos' ? 'macos' : c?.virtualization === 'nested' ? 'nested' : 'other',
    }
  })
  return { usage, envs }
}
// Only an explicit login may mint a key. Distinguish revocation from a
// temporary provider failure so retries never rotate a working credential.
async function existingIdentity(Cursor, store) {
  const c = await store.load()
  if (!c?.apiKey) {
    // A custom path might name an unrelated file. Don't overwrite a bad store.
    check(!fs.existsSync(store.path), 'invalid_sdk_store')
    return
  }
  if (c.apiKeyExpiresAtMs !== undefined && c.apiKeyExpiresAtMs <= Date.now() + 30000) return
  try {
    return { c, me: await Cursor.me({ apiKey: c.apiKey }) }
  } catch (e) {
    if (e.status === 401 || (e.code === 'unauthenticated' && !e.isRetryable)) return
    check(false, 'sdk_identity_check_failed')
  }
}
export async function session(launch = true, { Cursor, FileCredentialStore } = dependencies()) {
  const current = await existingIdentity(Cursor, new FileCredentialStore(credentialFile()))
  check(current, 'sdk_login_required')
  const { c, me } = current
  const who = local('grok', ['whoami'])
  let usage = {}
  try {
    usage = JSON.parse(local('grok', ['usage', '--json']))
  } catch (e) {
    if (launch) throw e
  }
  const owner = launch ? account(who, me, usage).owner : identity(who, me)
  const once = async (url, body) => {
    const response = await fetch('https://api.cursor.com/v1/environments' + url, {
      method: body ? 'POST' : 'GET',
      redirect: 'error',
      signal: AbortSignal.timeout(40000),
      headers: { Authorization: 'Bearer ' + c.apiKey, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    })
    check(response.ok, 'environment_api_' + response.status)
    const buf = await response.text()
    check(buf.length < 10000000, 'oversized_response')
    return JSON.parse(buf)
  }
  const api = async (url, body) => {
    if (body !== undefined) return once(url, body)
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        return await once(url)
      } catch (e) {
        if (
          attempt === 2 ||
          (!['TimeoutError', 'TypeError'].includes(e.name) &&
            !/^environment_api_50[0234]$/.test(e.safe || ''))
        )
          throw e
        await wait(1500 * (attempt + 1))
      }
    }
  }
  return {
    api,
    owner,
    sdkExpiresAtMs: c.apiKeyExpiresAtMs ?? null,
    keyFormat: c.apiKey.startsWith('grok_') ? 'fine_grained' : 'other',
    environments: personalEnvironments,
    used: Number.isFinite(usage.usedPercent) ? usage.usedPercent : null,
  }
}
// Identity and key format alone cannot establish access to the Build API.
export async function verifyEnvironmentRead(api, repo, id) {
  check(typeof id === 'string' && uuid.test(id), 'invalid_environment_id')
  const env = await api('/' + id)
  authorize(env, repo)
  check(env.id === id, 'environment_mismatch')
  const page = await api('/' + id + '/builds?limit=1')
  check(
    Array.isArray(page?.items) && page.items.every((b) => b?.environmentId === id),
    'invalid_build_list',
  )
}
export async function login({ Cursor, FileCredentialStore } = dependencies()) {
  const store = new FileCredentialStore(credentialFile())
  const current = await existingIdentity(Cursor, store)
  if (current)
    return { signedIn: true, reused: true, sdkExpiresAtMs: current.c.apiKeyExpiresAtMs ?? null }
  const server = http.createServer()
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const host = '127.0.0.1:' + server.address().port
  try {
    const { apiKeyExpiresAtMs } = await Cursor.auth.login({
      store,
      openBrowser: false,
      apiKeyName: 'Mobile checks',
      apiKeyTtlMs: loginTtlMs,
      signal: AbortSignal.timeout(600000),
      onLoginUrl: (url) => {
        const u = new URL(url)
        check(
          u.protocol === 'https:' && /(^|\.)(cursor\.com|grok\.com)$/.test(u.hostname),
          'unexpected_login_site',
        )
        server.on('request', (req, res) => {
          if (
            req.headers.host !== host ||
            req.url !== '/' ||
            req.method !== 'GET' ||
            !['none', undefined].includes(req.headers['sec-fetch-site']) ||
            !['document', undefined].includes(req.headers['sec-fetch-dest']) ||
            req.headers.origin
          ) {
            res.writeHead(403)
            return res.end('Open the address directly in this browser.')
          }
          res.writeHead(303, {
            location: url,
            'cache-control': 'no-store',
            'referrer-policy': 'no-referrer',
          })
          res.end()
          server.close()
        })
        output({ openInTrustedBrowser: 'http://' + host + '/' })
      },
    })
    return { signedIn: true, reused: false, sdkExpiresAtMs: apiKeyExpiresAtMs }
  } finally {
    server.close()
  }
}
export function bootstrap(job, version) {
  check(sha.test(version), 'release_commit_required')
  const payload = Buffer.from(JSON.stringify({ ...job, version })).toString('base64')
  // Only reviewed public files and a bounded, typed request cross the boundary.
  const files = [
    'scripts/cloud.py',
    'scripts/relay.cjs',
    'scripts/metro.cjs',
    'scripts/cloud/package.json',
    'scripts/cloud/package-lock.json',
  ]
  const hashes = Object.fromEntries(
    files.map((f) => [f, sha256(fs.readFileSync(path.join(kit, f)))]),
  )
  const code = [
    'import base64,hashlib,json,os,pathlib,subprocess,sys,tempfile,time,urllib.request',
    'job=json.loads(base64.b64decode("' + payload + '"))',
    'if time.time()>job["admitUntil"]: sys.exit(0)',
    'os.umask(0o077)',
    'with tempfile.TemporaryDirectory(prefix="mobile-check-") as d:',
    ' for f,h in ' + JSON.stringify(hashes) + '.items():',
    '  url="https://raw.githubusercontent.com/' +
      project +
      '/' +
      version +
      '/skills/grok-mobile-testing/"+f',
    '  b=urllib.request.urlopen(url,timeout=30).read(500000)',
    '  if hashlib.sha256(b).hexdigest()!=h: sys.exit(20)',
    '  (pathlib.Path(d)/pathlib.Path(f).name).write_bytes(b)',
    ' sys.exit(subprocess.run([sys.executable,"-I",d+"/cloud.py","--cloud"],input=json.dumps(job).encode()).returncode)',
  ].join('\n')
  return (
    'python3 -I -c "import base64;exec(base64.b64decode(\'' +
    Buffer.from(code).toString('base64') +
    '\'))"'
  )
}
export function validatePlan(p, ref, os, suite, preview) {
  check(sha.test(ref), 'invalid_commit')
  validateSuite(p.kind, os, suite)
  check(
    ['view', 'batch', 'refresh'].includes(preview) &&
      (preview === 'batch' || ['smoke', 'tests', 'full'].includes(suite)) &&
      (preview !== 'refresh' || (p.kind === 'expo' && p.marker !== null)),
    'invalid_mode',
  )
}
function newJob(p, ref, os, suite, preview, workspace) {
  validatePlan(p, ref, os, suite, preview)
  const id = crypto.randomBytes(12).toString('hex')
  const now = Math.floor(Date.now() / 1000)
  const job = {
    id,
    profile: p,
    sha: ref,
    ...(workspace ? { workspace } : {}),
    os,
    suite,
    preview,
    admitUntil: now + 1500,
    deadline: now + 4500,
  }
  const dir = secure(path.join(root, id))
  if (preview !== 'batch' || workspace?.bytes) {
    const kp = load('ssh2').utils.generateKeyPairSync('ed25519')
    const pair = crypto.generateKeyPairSync('rsa', { modulusLength: 3072 })
    job.viewer = kp.public.split(' ').slice(0, 2).join(' ')
    job.publicKey = pair.publicKey.export({ format: 'pem', type: 'spki' })
    save(dir, 'keys', {
      viewer: kp.private,
      box: pair.privateKey.export({ format: 'pem', type: 'pkcs8' }),
    })
  }
  return { dir, job }
}
function source(p, target) {
  return resolveSource(p.repo, target, (route, fields) => {
    const url = 'repos/' + p.repo + (route ? '/' + route : '')
    return JSON.parse(local('gh', ['api', url, '--jq', fields]))
  })
}
export function checkSource(p) {
  return source(p).sha
}
function pinned(p, target, ref) {
  const current = source(p, target)
  check(current.sha === ref, target ? 'branch_changed' : 'main_changed')
  return current.target
}
export function sdkInput(value, job) {
  const { repo, sha: commit, answer, digest, until } = value
  check(
    job.os === 'android' &&
      ['tests', 'full', 'smoke'].includes(job.suite) &&
      repo === job.profile.repo &&
      commit === job.sha &&
      digest === license &&
      Number.isSafeInteger(until) &&
      until > Date.now() / 1000 &&
      until <= job.deadline &&
      answer === 'y',
    'invalid_sdk_response',
  )
  return { repo, sha: commit, digest, answer, until }
}
function takeInput(file, job) {
  check(path.isAbsolute(file), 'untrusted_input_path')
  const dir = secure(path.join(root, 'responses'))
  check(
    path.dirname(file) === dir && /^[a-f0-9]{24}\.json$/.test(path.basename(file)),
    'untrusted_input_path',
  )
  const meta = fs.lstatSync(file)
  check(
    meta.isFile() && meta.nlink === 1 && meta.uid === process.getuid() && !(meta.mode & 0o077),
    'unsafe_response',
  )
  const data = sdkInput(read(file), job)
  fs.unlinkSync(file)
  return data
}
function describeWorkspace(p, ref, opts) {
  if (!opts.workspace) return {}
  const { workspace, files, omitted } = snapshot(p.repo, ref, opts)
  return { workspace, files, omittedUntracked: omitted }
}

async function launch(p, ref, os, suite, mode, version, opts) {
  let { input, target } = opts
  const release = JSON.parse(
    local('gh', ['api', 'repos/' + project + '/commits/' + version, '--jq', '{sha:.sha}']),
  )
  check(release.sha === version, 'unpublished_version')
  target = pinned(p, target, ref)
  const info = inspectCLI(p.repo)
  check(info.envs.length > 0, 'no_existing_authorization')
  const s = await session()
  await verifyEnvironmentRead(s.api, p.repo, info.envs[0].id)
  const localSource = opts.workspace && snapshot(p.repo, ref, opts)
  const { dir, job } = newJob(p, ref, os, suite, mode, localSource?.workspace)
  let install, base
  try {
    if (localSource?.bytes.length)
      fs.writeFileSync(path.join(dir, 'workspace.patch'), localSource.bytes, {
        flag: 'wx',
        mode: 0o600,
      })
    if (input) job.sdkInput = takeInput(input, job)
    else if (deviceSuite(job)) {
      const scoped = recurringInput(job, s.owner)
      if (scoped) {
        job.sdkInput = sdkInput(scoped, job)
        job.androidManaged = true
        if (!opts.cold) {
          base = androidBase(p.repo, ref, p.android.ndk)
          if (base) {
            job.androidImage = true
            job.admitUntil = imageAdmission(job)
          }
        }
      }
    }
    install = bootstrap(job, version)
    delete job.sdkInput
  } catch (e) {
    cleanup(dir)
    throw e
  }
  const config =
    os === 'ios' ? { platform: 'macos', install } : { virtualization: 'nested', install }
  if (base) config.build = base.build
  const name = 'mobile-check-' + job.id
  const record = {
    job,
    version,
    name,
    owner: s.owner,
    installHash: sha256(install),
    ...(base ? { baseHash: base.digest } : {}),
    usedBefore: s.used,
    target,
  }
  await submitEnvironment(s, dir, record, config)
  output({ run: job.id, phase: 'submitted', expires: job.deadline, target })
}
export async function submitEnvironment(s, dir, record, config) {
  // Persist recovery data before the only POST. A lost reply does not cancel the remote job.
  try {
    save(dir, 'state', record)
  } catch (e) {
    cleanup(dir)
    throw e
  }
  output({ run: record.job.id, phase: 'submitting_once' })
  let env
  try {
    env = await s.api('', {
      owner: 'personal',
      name: record.name,
      repos: [{ url: 'https://github.com/' + record.job.profile.repo }],
      environmentJson: JSON.stringify(config),
    })
  } catch (e) {
    if (e.safe) throw e
    check(false, 'create_unconfirmed_use_resume')
  }
  check(
    typeof env?.id === 'string' && uuid.test(env.id) && env.name === record.name,
    'create_unconfirmed_use_resume',
  )
  await owned(s, dir, record, env.id)
}
async function owned(s, dir, state, id = state.env) {
  check(
    s.owner === state.owner && state.name === 'mobile-check-' + state.job.id,
    'wrong_owner_or_run',
  )
  if (id === undefined) {
    const repo = state.job.profile.repo
    const matches = s.environments(repo).filter((e) => e?.name === state.name)
    check(matches.length > 0, 'environment_not_visible')
    check(
      matches.length === 1 && matchesRepo(matches[0], repo),
      'environment_not_unique_or_mismatched',
    )
    id = matches[0].publicId
  }
  check(typeof id === 'string' && uuid.test(id), 'invalid_environment_id')
  const e = await s.api('/' + id)
  authorize(e, state.job.profile.repo)
  check(e.id === id && e.name === state.name, 'wrong_environment')
  const c =
    typeof e.environmentJson === 'string' ? JSON.parse(e.environmentJson) : e.environmentJson
  check(
    c &&
      !e.repoFile &&
      !c.baseInstall && !c.image && !c.snapshot &&
      (state.baseHash
        ? state.job.androidImage && Object.keys(c.build ?? {}).sort().join() === 'context,dockerfile' &&
          c.build.dockerfile === imageConfig.dockerfile && c.build.context === imageConfig.context
        : !c.build) &&
      typeof c.install === 'string' &&
      sha256(c.install) === state.installHash &&
      (state.job.os === 'ios' ? c.platform === 'macos' : c.virtualization === 'nested'),
    'environment_changed',
  )
  // Never replace an existing binding or persist an unverified candidate.
  if (state.env === undefined) {
    const bound = save(dir, 'state', (current) => {
      check(
        current.job.id === state.job.id &&
          current.owner === state.owner &&
          current.installHash === state.installHash &&
          (current.env === undefined || current.env === id),
        'environment_binding_changed',
      )
      return { ...current, env: id }
    })
    Object.assign(state, bound)
  }
}
export function parsePage(text, id) {
  const events = []
  let envelope, uploadTicket
  for (const line of text.split('\n')) {
    const mark = 'GMT1 ' + id + ' '
    const position = line.indexOf(mark)
    if (position < 0) continue
    const body = line.slice(position + mark.length).trim()
    if (/^ticket [A-Za-z0-9+/]{512}$/.test(body)) envelope = body.slice(7)
    else if (/^upload [A-Za-z0-9+/]{512}$/.test(body)) uploadTicket = body.slice(7)
    else if (body.startsWith('{') && body.length < 768) {
      try {
        events.push(event(JSON.parse(body)))
      } catch {
        check(false, 'rejected_event')
      }
    }
  }
  return { events, envelope, uploadTicket }
}
export async function triggerOnce(api, dir, state) {
  const base = '/' + state.env + '/builds'
  const current = await api(base + '?limit=10')
  check(!state.build, 'build_already_exists')
  if (state.target) {
    const { preparing } = selectBuild(current, state, false)
    check(!preparing, 'environment_preparing')
  } else
    check(
      Array.isArray(current.items) && !current.items.length && !current.nextCursor,
      'build_already_exists',
    )
  const request = draftRequest(state)
  check(
    Date.now() / 1000 < state.job.admitUntil && !fs.existsSync(path.join(dir, 'stop')),
    'job_closed',
  )
  const lock = path.join(dir, 'trigger')
  try {
    fs.writeFileSync(lock, 'requested', { flag: 'wx', mode: 0o600 })
  } catch {
    check(false, 'request_already_attempted')
  }
  const b = await api(base, request)
  check(b.environmentId === state.env && /^bld-[\w-]{8,80}$/.test(b.id), 'unconfirmed_build')
  state.build = b.id
  save(dir, 'state', state)
  return { run: state.job.id, build: b.id, phase: 'requested' }
}
// A resumed job may return only part of its log. Do not infer passed tests from a green Build.
function hasEvidence(job, events) {
  const steps = new Map()
  for (const e of events) {
    const expected = e.step === 'workspace_tree' ? job.workspace?.tree : job.sha
    if (e.rc !== 0 || e.code !== 'ok' || e.failures || e.errors || (e.sha && e.sha !== expected))
      return false
    steps.set(e.step, e)
  }
  const { profile, suite, os } = job
  const expo = profile.kind === 'expo'
  const needs = (...names) => names.every((name) => steps.has(name))
  const tested = (name) => {
    const report = steps.get(name)
    return report?.tests > (report?.skipped ?? 0)
  }
  if (steps.get('source')?.sha !== job.sha) return false
  if (job.workspace ? !workspaceMatches(job, events) : needs('workspace_tree')) return false
  if (
    ['checks', 'regression'].includes(suite) &&
    (!needs('check_docs') || (!expo && !needs('check_migration')))
  )
    return false
  const all = suite === 'regression' || suite === 'full'
  if (expo) {
    if ((all || suite === 'types') && !needs('types_base', 'types')) return false
    if ((all || suite === 'sqlite') && !needs('sqlite')) return false
    if ((all || suite === 'jest') && (!needs('jest') || !tested('jest_report'))) return false
  } else if (all || suite === 'core') {
    const optional = suite === 'full' && needs('native_core_absent') && !needs('native_core')
    if (!optional && (!needs('native_core') || !tested('native_core_summary'))) return false
  }
  if (!['smoke', 'tests', 'full'].includes(suite)) return true
  if (job.androidManaged || job.androidImage) {
    if (!needs('stable_manifest', 'verified_sdk')) return false
    const image = !!steps.get('sdk_image')?.digest
    if (image === needs('sdk_fresh') || (image && !job.androidImage)) return false
  }
  const digest = steps.get('package')?.digest
  if (
    !digest ||
    steps.get('installed')?.digest !== digest ||
    !steps.get('device')?.device ||
    !steps.get('app')?.pid ||
    !needs('build', 'install', 'launch')
  )
    return false
  if (
    expo &&
    ((!needs('platform') && !needs('platform_test_absent')) ||
      steps.get('metro_source')?.sha !== job.sha ||
      !steps.get('metro')?.pid ||
      steps.get('metro_source').pid !== steps.get('metro').pid)
  )
    return false
  if (suite === 'smoke') return true
  if (os === 'android')
    return needs(profile.android.channelScript ? 'jvm' : 'android_tests') && tested('junit')
  return expo || (needs('xctest') && tested('test_totals'))
}

function workspaceMatches(job, events) {
  const tree = events.filter((e) => e.step === 'workspace_tree')
  return (
    tree.length === 1 &&
    tree[0].sha === job.workspace.tree &&
    tree[0].digest === job.workspace.digest &&
    tree[0].rc === 0 &&
    tree[0].code === 'ok' &&
    events.some((e) => e.step === 'source' && e.sha === job.sha && e.rc === 0 && e.code === 'ok')
  )
}

// Only watch sends the exact bytes approved at submission. Re-reading a mutable
// checkout here would let the same run silently test different edits.
async function deliver(dir, job, envelope) {
  const file = path.join(dir, 'workspace.patch')
  const stat = fs.lstatSync(file)
  check(
    stat.isFile() &&
      stat.uid === process.getuid() &&
      !(stat.mode & 0o077) &&
      stat.size === job.workspace.bytes &&
      stat.nlink === 1,
    'unsafe_workspace_patch',
  )
  const patch = fs.readFileSync(file)
  check(sha256(patch) === job.workspace.digest, 'workspace_changed_replan')
  const keys = read(path.join(dir, 'keys'))
  const info = ticket(envelope, keys.box, job, true)
  check(!fs.existsSync(path.join(dir, 'stop')), 'job_closed')
  await upload(info, keys.viewer, patch)
  fs.rmSync(file, { force: true })
}

export async function status(s, dir, state, watching = false) {
  await owned(s, dir, state)
  const base = '/' + state.env + '/builds'
  const id = state.job.id
  const page = await s.api(base + '?limit=10')
  const requested = !!state.build || fs.existsSync(path.join(dir, 'trigger'))
  const { build: b, preparing } = selectBuild(page, state, requested)
  if (!b) {
    if (fs.existsSync(path.join(dir, 'stop'))) return { run: id, phase: 'stopped' }
    if (Date.now() / 1000 >= state.job.admitUntil) return { run: id, phase: 'admission_closed' }
    if (preparing && !requested) return { run: id, phase: 'preparing_environment' }
    return { run: id, phase: requested ? 'waiting' : 'needs_trigger' }
  }
  check(
    b.environmentId === state.env &&
      (state.build
        ? b.id === state.build
        : requested
          ? b.trigger === 'MANUAL' && b.draft === true
          : ['CONFIG_CHANGE', 'RECURRING'].includes(b.trigger)),
    'unrecognized_build',
  )
  check(/^bld-[\w-]{8,80}$/.test(b.id) && /^[A-Z_]{2,40}$/.test(b.status), 'bad_build')
  const closed =
    Date.now() / 1000 >= state.job.deadline ||
    fs.existsSync(path.join(dir, 'stop')) ||
    terminal(b.status)
  if (closed) cleanup(dir)
  const refs = b.repoCommits ?? []
  check(Array.isArray(refs), 'invalid_build_commits')
  if (refs.length)
    check(
      refs.length === 1 &&
        github(refs[0].repoUrl) === state.job.profile.repo &&
        refs[0].commitSha === state.job.sha,
      'build_sha_mismatch',
    )
  const result = {
    run: id,
    version: state.version,
    usedBefore: state.usedBefore,
    ...(state.baseHash ? { androidBase: state.baseHash } : {}),
    logsComplete: false,
    phase: b.status,
    build: b.id,
    sha: state.job.sha,
    sourceConfirmed: !!refs.length,
    ...(state.target
      ? { target: state.target, requestedRefConfirmed: b.requestedRefs?.length === 1 }
      : {}),
    events: [],
  }
  // A later read can lose earlier pages. Persist only a per-Build marker,
  // including when a subsequent log request fails or watch reconnects.
  const seen = path.join(dir, 'worker-' + b.id)
  let imageError = false
  let uploadEnvelope
  let cursor = ''
  for (let i = 0; b.status !== 'SKIPPED' && i < 12; i++) {
    const page = await s.api(
      base + '/' + b.id + '/logs' + (cursor ? '?cursor=' + encodeURIComponent(cursor) : ''),
    )
    if (typeof page.text !== 'string') break
    if (state.baseHash && page.text.includes('GMT1 ' + id + ' ') && !fs.existsSync(seen))
      fs.writeFileSync(seen, '', { flag: 'a', mode: 0o600 })
    // Restrict log-based detection to pulling or exporting the base image.
    // A failed Dockerfile RUN can be a rejected SDK license or a digest mismatch.
    if (state.baseHash &&
        /^ERROR: (?:failed to build: )?failed to solve: failed to (?:resolve source metadata for|pull|export) /m.test(page.text))
      imageError = true
    const { events, envelope, uploadTicket } = parsePage(page.text, id)
    if (uploadTicket) uploadEnvelope = uploadTicket
    result.events.push(...events)
    if (envelope && !closed && fs.existsSync(path.join(dir, 'keys')))
      save(dir, 'ticket', { envelope })
    if (page.complete === true) {
      result.logsComplete = true
      break
    }
    if (!page.text || !page.nextCursor || cursor === page.nextCursor) break
    cursor = page.nextCursor
  }
  if (state.baseHash) {
    result.workerEventSeen = fs.existsSync(seen)
    // TERMINAL_FAILURE also covers invalid configuration and repository access.
    // Never classify an unknown failure code as an image failure.
    const failure = b.failure
    if (b.status === 'FAILED' && failure?.type === 'TERMINAL_FAILURE' &&
        (failure.code === 'dockerfile_contents_not_enabled' || (failure.code == null && imageError)))
      result.infrastructureFailure = true
  }
  if (state.job.workspace) {
    result.workspace = state.job.workspace
    result.baseConfirmed = result.sourceConfirmed
    result.workspaceConfirmed = workspaceMatches(state.job, result.events)
    result.sourceConfirmed = result.baseConfirmed && result.workspaceConfirmed
    const patchFile = path.join(dir, 'workspace.patch')
    if (result.sourceConfirmed) fs.rmSync(patchFile, { force: true })
    if (
      !closed &&
      uploadEnvelope &&
      result.baseConfirmed &&
      !result.workspaceConfirmed &&
      result.events.some(
        (e) =>
          e.step === 'workspace_base' && e.sha === state.job.sha && e.rc === 0 && e.code === 'ok',
      ) &&
      fs.existsSync(patchFile)
    ) {
      result.uploadPending = true
      if (watching) {
        await deliver(dir, state.job, uploadEnvelope)
        result.uploadPending = false
        result.uploaded = true
      }
    }
  }
  const proof = result.sourceConfirmed && hasEvidence(state.job, result.events)
  // Older workers reported only testsRun, which also counts skipped methods.
  const incompleteCore = result.events.some(
    (e) => (e.step === 'native_core_summary' && e.skipped !== 0) || e.step.startsWith('skip_'),
  )
  result.verified =
    proof &&
    !incompleteCore &&
    b.status === 'SUCCEEDED' &&
    result.events.at(-1)?.step === 'complete'
  result.previewAvailable = false
  if (
    !closed &&
    proof &&
    fs.existsSync(path.join(dir, 'ticket')) &&
    fs.existsSync(path.join(dir, 'keys'))
  ) {
    try {
      const t = ticket(
        read(path.join(dir, 'ticket')).envelope,
        read(path.join(dir, 'keys')).box,
        state.job,
      )
      result.previewAvailable = true
      result.previewUntil = t.until
    } catch {
      cleanup(dir)
    }
  }
  result.usedAfter = s.used
  save(dir, 'result.json', result)
  return result
}
function cleanup(dir) {
  for (const file of ['keys', 'ticket', 'approve', 'live', 'workspace.patch']) {
    try {
      fs.unlinkSync(path.join(dir, file))
    } catch (e) {
      if (e.code !== 'ENOENT') throw e
    }
  }
}
async function main([op, ...args]) {
  if (op === 'sweep') {
    const cleared = []
    for (const id of fs.readdirSync(secure(root)).filter((x) => runId.test(x))) {
      const dir = secure(path.join(root, id))
      if (
        fs.existsSync(path.join(dir, 'state')) &&
        read(path.join(dir, 'state')).job.deadline <= Date.now() / 1000
      ) {
        cleanup(dir)
        cleared.push(id)
      }
    }
    return output({ cleared })
  }
  if (op === 'setup') return output(setup())
  if (op === 'login') return output(await login())
  if (op === 'android-sdk') {
    const [file, repo, action, digest] = args
    const p = profile(read(path.resolve(file)), repo)
    check((action === 'allow' && args.length === 4 && digest === license) ||
      (action === 'revoke' && args.length === 3), 'invalid_sdk_scope')
    const owner = action === 'allow' ? (await session()).owner : undefined
    return output({ repo: p.repo, androidAuto: permission(p.repo, owner, action, digest) })
  }
  if (['doctor', 'plan', 'start', 'test', 'update'].includes(op)) {
    const [file, repo, ref, os, suite, mode, version] = args
    const p = profile(read(path.resolve(file)), repo)
    if (op === 'doctor') {
      const opts = options(args.slice(2), false)
      const base = source(p, opts.target)
      const { usage: u, envs } = inspectCLI(p.repo)
      const report = {
        repo: p.repo,
        ...base,
        ...describeWorkspace(p, base.sha, opts),
        envs,
        plan: u.plan === 'Ultra' ? 'Ultra' : 'other',
        payAsYouGoOff: u.payAsYouGo?.mode === 'disabled',
        usedPercent: u.usedPercent,
        sdk: false,
        grokSdkAuthenticated: false,
        environmentRead: false,
      }
      try {
        const s = await session()
        report.sdk = true
        report.grokSdkAuthenticated = true
        try {
          report.androidAuto = permission(p.repo, s.owner)
        } catch {
          // A malformed Android-only store must not disable unrelated iOS jobs.
          report.androidAuto = false
          report.androidGrantError = 'invalid_android_grant'
        }
        report.androidSdk = 'checked_in_build'
        report.keyFormat = s.keyFormat
        report.sdkExpiresAtMs = s.sdkExpiresAtMs
        check(envs.length > 0, 'no_existing_authorization')
        await verifyEnvironmentRead(s.api, p.repo, envs[0].id)
        report.environmentRead = true
      } catch (e) {
        report.block = e.safe || 'sdk_check_failed'
      }
      output(report)
      if (!report.environmentRead) process.exitCode = 2
      return
    }
    check(sha.test(ref) && sha.test(version), 'full_sha_required')
    validatePlan(p, ref, os, suite, mode)
    const opts = options(args.slice(7), op !== 'plan')
    check(!opts.cold || (deviceSuite({ os, suite }) && !opts.input), 'invalid_android_base')
    if (op === 'plan') {
      const target = opts.target && pinned(p, opts.target, ref)
      return output({
        target,
        repo: p.repo,
        sha: ref,
        version,
        os,
        suite,
        mode,
        kind: p.kind,
        configDigest: sha256(JSON.stringify(p)),
        ...describeWorkspace(p, ref, opts),
      })
    }
    check(op !== 'test' || mode === 'batch')
    return launch(p, ref, os, suite, mode, version, opts)
  }
  const [id, code] = args
  check(runId.test(id), 'invalid_run')
  const dir = secure(path.join(secure(root), id))
  const state = read(path.join(dir, 'state'))
  check(state.job.id === id, 'state_mismatch')
  if (Date.now() / 1000 >= state.job.deadline) cleanup(dir)
  if (op === 'trigger') {
    check(uuid.test(state.env), 'resume_before_trigger')
    check(args.length === 2 && code === '--approved', 'explicit_approval_required')
    const s = await session()
    await owned(s, dir, state)
    pinned(state.job.profile, state.target, state.job.sha)
    return output(await triggerOnce(s.api, dir, state))
  }
  if (op === 'artifacts') return output(read(path.join(dir, 'result.json'), 200000))
  if (op === 'pair') {
    check(/^[0-9a-f]{12}$/.test(code) && fs.existsSync(path.join(dir, 'live')), 'not_pairable')
    save(dir, 'approve', { code })
    return output({ submitted: true })
  }
  if (op === 'preview') {
    check(
      read(path.join(dir, 'result.json'), 200000).previewAvailable &&
        !fs.existsSync(path.join(dir, 'stop')),
      'preview_not_ready',
    )
    const keys = read(path.join(dir, 'keys'))
    const info = ticket(read(path.join(dir, 'ticket')).envelope, keys.box, state.job)
    return serve(dir, state.job, info, keys.viewer)
  }
  if (op === 'stop') {
    fs.writeFileSync(path.join(dir, 'stop'), '1')
    cleanup(dir)
    if (code === '--remove-environment') {
      const s = await session(false)
      await owned(s, dir, state)
      local('grok', ['env', 'delete', state.env, '--yes'])
      return output({ local: 'stopped', environment: 'removed', vmTermination: 'unconfirmed' })
    }
    return output({ local: 'stopped', remote: 'bounded_by_deadline' })
  }
  check(['status', 'resume', 'watch'].includes(op), 'unknown_operation')
  const s = await session(false)
  do {
    const r = await status(s, dir, state, op === 'watch')
    output(r)
    if (
      op !== 'watch' ||
      ['needs_trigger', 'stopped', 'admission_closed'].includes(r.phase) ||
      r.previewAvailable ||
      terminal(r.phase)
    )
      return
    await wait(batchPollMs(state.job, r.phase))
  } while (Date.now() / 1000 < state.job.deadline)
  cleanup(dir)
  check(false, 'expired')
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((e) => {
    output({ error: e.safe || 'operation_failed_check_private_state' })
    process.exitCode = 1
  })
}
