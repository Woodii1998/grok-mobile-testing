import { createHash } from 'node:crypto'
export function check(ok, code = 'invalid_input') {
  if (!ok) throw Object.assign(new Error(code), { safe: code })
}
export const sha256 = (v) => createHash('sha256').update(v).digest('hex')
export const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i
export const sha = /^[0-9a-f]{40}$/
export const runId = /^[0-9a-f]{24}$/
const name = /^[A-Za-z][A-Za-z0-9_-]{0,70}$/
export function github(value) {
  check(typeof value === 'string')
  const s = value.replace(/^(?:https:\/\/)?github\.com\//i, '').replace(/\.git$/i, '')
  check(/^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9_][a-z0-9_.-]{0,99}$/i.test(s), 'invalid_repository')
  return s.toLowerCase()
}
export function identity(who, me) {
  const email = String(me.userEmail || '')
    .trim()
    .toLowerCase()
  check(
    me.userId &&
      /^[^@\s]+@[^@\s]+$/.test(email) &&
      who.toLowerCase().trim().split(/\s+/).at(-1) === email,
    'account_mismatch',
  )
  return sha256(String(me.userId))
}
export function account(who, me, u) {
  const owner = identity(who, me)
  check(
    u.status === 'ok' &&
      !u.partialFailure &&
      u.plan === 'Ultra' &&
      u.payAsYouGo?.mode === 'disabled' &&
      Number.isFinite(u.usedPercent) &&
      u.usedPercent >= 0 &&
      u.usedPercent < 90,
    'billing_guard',
  )
  return { plan: 'Ultra', usedPercent: u.usedPercent, overage: false, owner }
}
export function authorize(env, repo) {
  check(
    uuid.test(env.id) &&
      env.owner === 'personal' &&
      Array.isArray(env.repos) &&
      env.repos.length === 1 &&
      github(env.repos[0].url) === repo,
    'environment_mismatch',
  )
}
export function profile(p, selected) {
  check(
    p &&
      Object.getPrototypeOf(p) === Object.prototype &&
      Object.keys(p).sort().join(',') === 'android,app,ios,kind,linkScheme,marker,repo,schema' &&
      p.schema === 1 &&
      ['expo', 'native'].includes(p.kind),
    'invalid_profile',
  )
  check(github(p.repo) === github(selected), 'repository_mismatch')
  check(
    typeof p.app === 'string' &&
      p.app.length < 151 &&
      /^[a-zA-Z][a-zA-Z0-9_]*(?:\.[a-zA-Z][a-zA-Z0-9_]*)+$/.test(p.app),
    'invalid_app',
  )
  const path = (x) =>
    typeof x === 'string' && x.split('/').length <= 10 && x.split('/').every((s) => name.test(s))
  check(
    p.kind === 'native'
      ? p.linkScheme === null && p.marker === null
      : typeof p.linkScheme === 'string' &&
          /^[a-z][a-z0-9+.-]{1,60}$/.test(p.linkScheme) &&
          (p.marker === null ||
            (typeof p.marker === 'string' && p.marker.endsWith('.tsx') && path(p.marker.slice(0, -4)))),
    'invalid_expo',
  )
  const i = p.ios,
    a = p.android
  check(
    i &&
      Object.keys(i).sort().join(',') === 'dir,project,scheme' &&
      path(i.dir) &&
      typeof i.project === 'string' &&
      /^[A-Za-z][\w-]{0,70}\.(?:xcodeproj|xcworkspace)$/.test(i.project) &&
      typeof i.scheme === 'string' &&
      name.test(i.scheme),
    'invalid_ios',
  )
  check(
    a &&
      Object.keys(a).sort().join(',') === 'apk,channelScript,dir,ndk,tasks' &&
      path(a.dir) &&
      typeof a.apk === 'string' &&
      path(a.apk.slice(0, -4)) &&
      a.apk.endsWith('.apk') &&
      typeof a.ndk === 'string' &&
      /^\d{2}\.\d\.\d{7,8}$/.test(a.ndk),
    'invalid_android',
  )
  check(
    (a.channelScript === null ||
      (p.kind === 'expo' &&
        typeof a.channelScript === 'string' &&
        /^scripts\/[A-Za-z0-9_-]{1,50}\.mjs$/.test(a.channelScript))) &&
      Array.isArray(a.tasks) &&
      a.tasks.length <= 12 &&
      a.tasks.every(
        (t) => typeof t === 'string' && /^:[A-Za-z0-9_-]{1,50}:test[A-Za-z0-9_]{0,60}$/.test(t),
      ),
    'invalid_tasks',
  )
  return { ...p, repo: github(selected) }
}
export function validateSuite(kind, os, suite) {
  check(['ios', 'android'].includes(os), 'invalid_platform')
  const common = ['smoke', 'tests', 'full']
  check(
    [
      ...common,
      ...(kind === 'expo'
        ? ['jest', 'sqlite', 'types', 'checks', 'regression']
        : ['core', 'checks', 'regression']),
    ].includes(suite),
    'invalid_suite',
  )
}
const codes = new Set([
  'ok',
  'failed',
  'license_required',
  'sdk_missing',
  'source_mismatch',
  'kvm_missing',
  'timeout',
  'unsupported_host',
  'device_missing',
  'identity_mismatch',
  'expired',
  'missing_tool',
  'not_ready',
])
export function event(raw) {
  check(
    raw &&
      typeof raw.step === 'string' &&
      /^[a-z][a-z0-9_]{0,48}$/.test(raw.step) &&
      codes.has(raw.code) &&
      Number.isInteger(raw.rc) &&
      Math.abs(raw.rc) < 10000 &&
      Number.isFinite(raw.seconds) &&
      raw.seconds >= 0 &&
      raw.seconds <= 10800,
    'rejected_event',
  )
  const out = { step: raw.step, code: raw.code, rc: raw.rc, seconds: raw.seconds }
  for (const key of ['sha', 'digest', 'device', 'abi', 'tests', 'failures', 'errors', 'skipped', 'pid']) {
    if (raw[key] === undefined) continue
    const v = raw[key]
    check(
      key === 'sha'
        ? sha.test(v)
        : key === 'digest'
          ? /^[a-f0-9]{64}$/.test(v)
          : key === 'device'
            ? uuid.test(v) || /^emulator-\d{4,5}$/.test(v)
            : key === 'abi'
              ? ['x86_64', 'arm64-v8a'].includes(v)
              : Number.isSafeInteger(v) && v >= 0 && v < 1e8,
      'rejected_event',
    )
    out[key] = v
  }
  return out
}
