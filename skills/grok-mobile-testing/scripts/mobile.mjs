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
import { kit, root, secure, dependencies, local, load, setup, save, read } from './runtime.mjs'
import { ticket, serve } from './preview.mjs'

const output = (x) => console.log(JSON.stringify(x))
const project = 'Woodii1998/grok-mobile-testing'
const wait = (ms) => new Promise((r) => setTimeout(r, ms))
const authFile = () => process.env.MOBILE_SDK_STORE || path.join(root, 'auth.json')

export function inspectCLI(repo) {
  const usage = JSON.parse(local('grok', ['usage', '--json']))
  const entries = JSON.parse(
    local('grok', ['env', 'get', 'https://github.com/' + repo]),
  ).personalEnvironments
  const usable = entries.filter(
    (e) =>
      e.scope === 'PERSONAL' &&
      uuid.test(e.publicId) &&
      e.repos?.length === 1 &&
      github(e.repos[0]) === repo,
  )
  const envs = usable.map((e) => {
    const c = typeof e.environmentJson === 'string' ? JSON.parse(e.environmentJson) : e.environmentJson
    return {
      id: e.publicId,
      platform: c?.platform === 'macos' ? 'macos' : c?.virtualization === 'nested' ? 'nested' : 'other',
    }
  })
  return { usage, envs }
}
export async function session(launch = true) {
  const { Cursor, FileCredentialStore } = dependencies()
  const c = await new FileCredentialStore(authFile()).load()
  check(
    c && c.apiKey && (!c.apiKeyExpiresAtMs || c.apiKeyExpiresAtMs > Date.now() + 30000),
    'sdk_login_required',
  )
  const me = await Cursor.me({ apiKey: c.apiKey })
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
  return { api, owner, used: Number.isFinite(usage.usedPercent) ? usage.usedPercent : null }
}
async function login() {
  const { Cursor, FileCredentialStore } = dependencies()
  const store = new FileCredentialStore(path.join(root, 'auth.json'))
  check((await Cursor.auth.status({ store })).status === 'logged-out', 'already_signed_in')
  const server = http.createServer()
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const host = '127.0.0.1:' + server.address().port
  try {
    await Cursor.auth.login({
      store,
      openBrowser: false,
      apiKeyName: 'Mobile checks',
      apiKeyTtlMs: 7200000,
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
    output({ signedIn: true })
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
  const hashes = Object.fromEntries(files.map((f) => [f, sha256(fs.readFileSync(path.join(kit, f)))]))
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
function newJob(p, ref, os, suite, preview) {
  validatePlan(p, ref, os, suite, preview)
  const id = crypto.randomBytes(12).toString('hex')
  const now = Math.floor(Date.now() / 1000)
  const job = {
    id,
    profile: p,
    sha: ref,
    os,
    suite,
    preview,
    admitUntil: now + 1500,
    deadline: now + 4500,
  }
  const dir = secure(path.join(root, id))
  if (preview !== 'batch') {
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
export function checkSource(p) {
  const value = JSON.parse(
    local('gh', ['api', 'repos/' + p.repo + '/commits/main', '--jq', '{sha:.sha}']),
  )
  check(sha.test(value.sha), 'unknown_head')
  return value.sha
}
export function sdkInput(value, job) {
  const { repo, sha: commit, answer, digest, until } = value
  check(
    job.os === 'android' &&
      ['tests', 'full', 'smoke'].includes(job.suite) &&
      repo === job.profile.repo &&
      commit === job.sha &&
      digest === '04014192ecec9cc6ad88bf0495cce9be4b8f715471cd514c2ee1e3f827b4583e' &&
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
async function launch(p, ref, os, suite, mode, version, input) {
  const release = JSON.parse(
    local('gh', ['api', 'repos/' + project + '/commits/' + version, '--jq', '{sha:.sha}']),
  )
  check(release.sha === version, 'unpublished_version')
  check(checkSource(p) === ref, 'main_changed')
  const info = inspectCLI(p.repo)
  check(info.envs.length > 0, 'no_existing_authorization')
  const s = await session()
  const original = await s.api('/' + info.envs[0].id)
  authorize(original, p.repo)
  check(original.id === info.envs[0].id, 'environment_mismatch')
  const { dir, job } = newJob(p, ref, os, suite, mode)
  let install
  try {
    if (input) job.sdkInput = takeInput(input, job)
    install = bootstrap(job, version)
    delete job.sdkInput
  } catch (e) {
    cleanup(dir)
    throw e
  }
  const config = os === 'ios' ? { platform: 'macos', install } : { virtualization: 'nested', install }
  const name = 'mobile-check-' + job.id
  const record = { job, version, name, owner: s.owner, installHash: sha256(install), usedBefore: s.used }
  save(dir, 'state', record)
  output({ run: job.id, phase: 'submitting_once' })
  let env
  try {
    env = await s.api('', {
      owner: 'personal',
      name,
      repos: [{ url: 'https://github.com/' + p.repo }],
      environmentJson: JSON.stringify(config),
    })
    check(uuid.test(env.id) && env.name === name, 'create_unconfirmed')
  } catch (e) {
    cleanup(dir)
    throw e
  }
  record.env = env.id
  save(dir, 'state', record)
  await owned(s, record)
  output({ run: job.id, phase: 'submitted', expires: job.deadline })
}
async function owned(s, state) {
  check(s.owner === state.owner && uuid.test(state.env), 'wrong_owner_or_unconfirmed')
  const e = await s.api('/' + state.env)
  authorize(e, state.job.profile.repo)
  check(e.id === state.env && e.name === 'mobile-check-' + state.job.id, 'wrong_environment')
  const c = typeof e.environmentJson === 'string' ? JSON.parse(e.environmentJson) : e.environmentJson
  check(
    c &&
      !e.repoFile &&
      !c.baseInstall &&
      typeof c.install === 'string' &&
      sha256(c.install) === state.installHash &&
      (state.job.os === 'ios' ? c.platform === 'macos' : c.virtualization === 'nested'),
    'environment_changed',
  )
}
export function parsePage(text, id) {
  const events = []
  let envelope
  for (const line of text.split('\n')) {
    const mark = 'GMT1 ' + id + ' '
    const position = line.indexOf(mark)
    if (position < 0) continue
    const body = line.slice(position + mark.length).trim()
    if (/^ticket [A-Za-z0-9+/]{512}$/.test(body)) envelope = body.slice(7)
    else if (body.startsWith('{') && body.length < 768) {
      try {
        events.push(event(JSON.parse(body)))
      } catch {
        check(false, 'rejected_event')
      }
    }
  }
  return { events, envelope }
}
export async function triggerOnce(api, dir, state) {
  const base = '/' + state.env + '/builds'
  const current = await api(base + '?limit=10')
  check(Array.isArray(current.items) && !current.items.length, 'build_already_exists')
  check(Date.now() / 1000 < state.job.admitUntil && !fs.existsSync(path.join(dir, 'stop')), 'job_closed')
  const lock = path.join(dir, 'trigger')
  try {
    fs.writeFileSync(lock, 'requested', { flag: 'wx', mode: 0o600 })
  } catch {
    check(false, 'request_already_attempted')
  }
  const b = await api(base, { draft: true })
  check(b.environmentId === state.env && /^bld-[\w-]{8,80}$/.test(b.id), 'unconfirmed_build')
  state.build = b.id
  save(dir, 'state', state)
  return { run: state.job.id, build: b.id, phase: 'requested' }
}
async function status(s, dir, state) {
  await owned(s, state)
  const base = '/' + state.env + '/builds'
  const id = state.job.id
  const builds = (await s.api(base + '?limit=10')).items
  const requested = fs.existsSync(path.join(dir, 'trigger'))
  if (!builds.length) return { run: id, phase: requested ? 'waiting' : 'needs_trigger' }
  check(builds.length === 1, 'multiple_builds')
  const b = builds[0]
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
  const refs = b.repoCommits || []
  if (refs.length)
    check(
      refs.length === 1 &&
        github(refs[0].repoUrl) === state.job.profile.repo &&
        refs[0].commitSha === state.job.sha,
      'build_sha_mismatch',
    )
  const closed =
    Date.now() / 1000 >= state.job.deadline ||
    fs.existsSync(path.join(dir, 'stop')) ||
    ['SUCCEEDED', 'FAILED', 'CANCELLED', 'CANCELED'].includes(b.status)
  if (closed) cleanup(dir)
  const result = {
    run: id,
    version: state.version,
    usedBefore: state.usedBefore,
    phase: b.status,
    build: b.id,
    sha: state.job.sha,
    sourceConfirmed: !!refs.length,
    events: [],
  }
  let cursor = ''
  for (let i = 0; i < 12; i++) {
    const page = await s.api(
      base + '/' + b.id + '/logs' + (cursor ? '?cursor=' + encodeURIComponent(cursor) : ''),
    )
    const { events, envelope } = parsePage(page.text || '', id)
    result.events.push(...events)
    if (envelope && !closed && fs.existsSync(path.join(dir, 'keys'))) save(dir, 'ticket', { envelope })
    if (page.complete || !page.text || !page.nextCursor || cursor === page.nextCursor) break
    cursor = page.nextCursor
  }
  const proof = result.events.some((x) => x.step === 'source' && x.sha === state.job.sha && x.rc === 0)
  result.verified =
    result.sourceConfirmed &&
    proof &&
    b.status === 'SUCCEEDED' &&
    result.events.at(-1)?.step === 'complete' &&
    result.events.every((x) => x.rc === 0 && x.code === 'ok')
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
  for (const file of ['keys', 'ticket', 'approve', 'live']) {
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
  if (op === 'login') return login()
  if (['doctor', 'plan', 'start', 'test', 'update'].includes(op)) {
    const [file, repo, ref, os, suite, mode, version, flag] = args
    const p = profile(read(path.resolve(file)), repo)
    if (op === 'doctor') {
      const { usage: u, envs } = inspectCLI(p.repo)
      const report = {
        repo: p.repo,
        sha: checkSource(p),
        envs,
        plan: u.plan === 'Ultra' ? 'Ultra' : 'other',
        payAsYouGoOff: u.payAsYouGo?.mode === 'disabled',
        usedPercent: u.usedPercent,
        sdk: false,
      }
      try {
        await session()
        report.sdk = true
      } catch (e) {
        report.block = e.safe || 'sdk_check_failed'
      }
      output(report)
      if (!report.sdk || !envs.length) process.exitCode = 2
      return
    }
    check(sha.test(ref) && sha.test(version), 'full_sha_required')
    validatePlan(p, ref, os, suite, mode)
    if (op === 'plan')
      return output({
        repo: p.repo,
        sha: ref,
        version,
        os,
        suite,
        mode,
        kind: p.kind,
        configDigest: sha256(JSON.stringify(p)),
      })
    check(
      flag === '--approved' &&
        (args.length === 8 || (args.length === 10 && args[8] === '--sdk-input' && args[9])),
      'explicit_approval_required',
    )
    check(op !== 'test' || mode === 'batch')
    return launch(p, ref, os, suite, mode, version, args[9])
  }
  const [id, code] = args
  check(runId.test(id), 'invalid_run')
  const dir = secure(path.join(secure(root), id))
  const state = read(path.join(dir, 'state'))
  check(state.job.id === id, 'state_mismatch')
  if (Date.now() / 1000 >= state.job.deadline) cleanup(dir)
  if (op === 'trigger') {
    check(args.length === 2 && code === '--approved', 'explicit_approval_required')
    check(checkSource(state.job.profile) === state.job.sha, 'main_changed')
    const s = await session()
    await owned(s, state)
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
      await owned(s, state)
      local('grok', ['env', 'delete', state.env, '--yes'])
      return output({ local: 'stopped', environment: 'removed', vmTermination: 'unconfirmed' })
    }
    return output({ local: 'stopped', remote: 'bounded_by_deadline' })
  }
  check(['status', 'resume', 'watch'].includes(op), 'unknown_operation')
  const s = await session(false)
  do {
    const r = await status(s, dir, state)
    output(r)
    if (
      op !== 'watch' ||
      r.phase === 'needs_trigger' ||
      r.previewAvailable ||
      ['SUCCEEDED', 'FAILED', 'CANCELLED', 'CANCELED'].includes(r.phase)
    )
      return
    await wait(15000)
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
