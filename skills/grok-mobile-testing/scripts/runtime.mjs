import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { execFileSync } from 'node:child_process'
import { check, sha256 } from './policy.mjs'

process.umask(0o077)
export const kit = fileURLToPath(new URL('../', import.meta.url))
export const root = path.join(os.homedir(), '.local', 'state', 'grok-mobile-testing')
export function secure(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const st = fs.lstatSync(dir)
  check(st.isDirectory() && st.uid === process.getuid() && !(st.mode & 0o077), 'unsafe_state_directory')
  return dir
}
// The SDK may tighten permissions on load. Reject unsafe destinations before it
// touches them, including overrides under a Git checkout or a linked worktree.
export function credentialFile(file = process.env.MOBILE_SDK_STORE || path.join(root, 'auth.json')) {
  check(path.isAbsolute(file) && path.normalize(file) === file, 'unsafe_sdk_store')
  const parent = path.dirname(file)
  const dir = fs.lstatSync(parent, { throwIfNoEntry: false })
  check(dir?.isDirectory() && dir.uid === process.getuid() && !(dir.mode & 0o077), 'unsafe_sdk_store')
  for (let dir = fs.realpathSync(parent); ; dir = path.dirname(dir)) {
    check(!fs.lstatSync(path.join(dir, '.git'), { throwIfNoEntry: false }), 'unsafe_sdk_store')
    if (dir === path.dirname(dir)) break
  }
  const st = fs.lstatSync(file, { throwIfNoEntry: false })
  if (st) {
    check(
      st.isFile() && st.uid === process.getuid() && st.nlink === 1 && !(st.mode & 0o077),
      'unsafe_sdk_store',
    )
  }
  return file
}
export const runtime = path.join(root, sha256(fs.readFileSync(path.join(kit, 'package-lock.json'))))
export const load = createRequire(path.join(runtime, 'package.json'))
export function local(bin, args, cwd = secure(root), timeout = 40000) {
  const env = { ...process.env }
  for (const key of Object.keys(env))
    if (/^(CURSOR_|GROK_|MOBILE_SDK_STORE|NODE_OPTIONS|NODE_PATH|GH_HOST|GIT_|npm_config_)/i.test(key))
      delete env[key]
  try {
    return execFileSync(bin, args, {
      cwd,
      timeout,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env,
      maxBuffer: 4194304,
    })
  } catch {
    check(false, 'local_' + bin.replace(/\W/g, '_') + '_failed')
  }
}
export function setup() {
  secure(root)
  if (fs.existsSync(runtime)) {
    secure(runtime)
    check(fs.existsSync(path.join(runtime, '.ready')), 'incomplete_runtime')
    return { ready: true }
  }
  const tmp = fs.mkdtempSync(path.join(root, 'install-'))
  try {
    for (const f of ['package.json', 'package-lock.json'])
      fs.copyFileSync(path.join(kit, f), path.join(tmp, f))
    const lock = JSON.parse(fs.readFileSync(path.join(tmp, 'package-lock.json')))
    for (const [name, d] of Object.entries(lock.packages))
      if (name)
        check(
          d.resolved?.startsWith('https://registry.npmjs.org/') && d.integrity?.startsWith('sha512-'),
          'unexpected_dependency',
        )
    local(
      'npm',
      [
        'ci',
        '--ignore-scripts',
        '--registry=https://registry.npmjs.org',
        '--no-audit',
        '--no-fund',
        '--userconfig=/dev/null',
      ],
      tmp,
      180000,
    )
    fs.writeFileSync(path.join(tmp, '.ready'), '1')
    fs.renameSync(tmp, runtime)
  } finally {
    if (fs.existsSync(tmp)) fs.rmSync(tmp, { recursive: true, force: true })
  }
  return { ready: true }
}
export function dependencies() {
  secure(root)
  check(fs.existsSync(path.join(runtime, '.ready')), 'setup_required')
  secure(runtime)
  for (const k of Object.keys(process.env))
    if (/^CURSOR_|^GROK_(BACKEND|API|WEBSITE)/.test(k)) delete process.env[k]
  return load('@cursor/sdk')
}
export function save(dir, name, value) {
  const p = path.join(dir, name)
  const pending = p + '.new'
  const fd = fs.openSync(pending, 'wx', 0o600)
  try {
    // Read-modify-write under the same exclusive slot used by every writer.
    const next = typeof value === 'function' ? value(read(p)) : value
    fs.writeFileSync(fd, JSON.stringify(next))
    fs.renameSync(pending, p)
    return next
  } catch (e) {
    fs.unlinkSync(pending)
    throw e
  } finally {
    fs.closeSync(fd)
  }
}
export function read(file, limit = 16384) {
  const st = fs.lstatSync(file)
  check(st.isFile() && st.size <= limit, 'unsafe_file')
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}
