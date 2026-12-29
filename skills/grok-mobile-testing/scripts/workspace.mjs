import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { check, github, sha, sha256 } from './policy.mjs'

const maxBytes = 64 * 1024 * 1024
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const names = (raw) => decoder.decode(raw).split('\0').filter(Boolean)
const sensitive =
  /(^|\/)(\.env(?:\..*)?|\.npmrc|auth\.json|\.grok|\.cursor|\.local|\.netrc|\.pypirc|\.ssh|\.aws|\.gnupg|id_(rsa|ecdsa|ed25519)|credentials(?:\.json)?|local\.properties|key\.properties|google-services\.json|GoogleService-Info\.plist|.*\.(?:p12|pfx|jks|keystore|pem|key|p8|mobileprovision))($|\/)/i
function safeFile(name) {
  check(!sensitive.test(name), 'sensitive_workspace_path')
  check(!/[\x00-\x1f\\]/.test(name), 'unsupported_workspace_path')
}

// The isolated Git process intentionally cannot invoke clean filters. Keep an
// index pointer only when the materialized LFS file still matches it exactly.
function preserveLfs(dir, isolated) {
  const paths = isolated(['ls-files', '-z'])
  const attrs = names(isolated(['check-attr', '--cached', '-z', '--stdin', 'filter'], paths))
  const keep = []
  for (let i = 0; i < attrs.length; i += 3) {
    if (attrs[i + 2] !== 'lfs') continue
    const file = attrs[i],
      full = path.join(dir, file)
    const stat = fs.lstatSync(full, { throwIfNoEntry: false })
    if (!stat?.isFile()) continue
    check(fs.realpathSync(full) === full, 'unsupported_workspace_link')
    const spec = ':' + file
    check(Number(isolated(['cat-file', '-s', spec])) <= 256, 'unsupported_lfs_change')
    const pointer = isolated(['cat-file', 'blob', spec])
    const match = pointer
      .toString()
      .match(
        /^version https:\/\/git-lfs.github.com\/spec\/v1\noid sha256:([a-f0-9]{64})\nsize ([0-9]+)\n?$/,
      )
    check(match, 'unsupported_lfs_change')
    if (stat.size === pointer.length && fs.readFileSync(full).equals(pointer)) continue
    check(stat.size === Number(match[2]), 'unsupported_lfs_change')
    const fd = fs.openSync(full, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
    try {
      const buf = Buffer.allocUnsafe(1024 * 1024)
      const hash = createHash('sha256')
      for (;;) {
        const n = fs.readSync(fd, buf)
        if (!n) break
        hash.update(buf.subarray(0, n))
      }
      check(hash.digest('hex') === match[1], 'unsupported_lfs_change')
    } finally {
      fs.closeSync(fd)
    }
    const mode = isolated(['ls-files', '--stage', '--', file]).toString().slice(0, 6)
    check(mode === (stat.mode & 0o100 ? '100755' : '100644'), 'unsupported_lfs_change')
    keep.push(file)
  }
  if (keep.length)
    isolated(['update-index', '--skip-worktree', '-z', '--stdin'], keep.join('\0') + '\0')
}

// Build a private index and object store. Never stage or commit in the user's
// repository. Its hooks, clean filters, diff drivers and fsmonitor must not run.
export function snapshot(repo, base, opts) {
  check(sha.test(base), 'invalid_commit')
  const dir = fs.realpathSync(opts.workspace)
  check(fs.existsSync(path.join(dir, '.git')), 'workspace_root_required')
  const env = {
    PATH: process.env.PATH,
    HOME: os.homedir(),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
    GIT_NO_LAZY_FETCH: '1',
    GIT_NO_REPLACE_OBJECTS: '1',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_LITERAL_PATHSPECS: '1',
  }
  function git(args, extra = {}, input) {
    try {
      return execFileSync(
        'git',
        [
          '-c',
          'core.hooksPath=/dev/null',
          '-c',
          'core.fsmonitor=false',
          '-c',
          'core.untrackedCache=false',
          '-c',
          'protocol.allow=never',
          ...args,
        ],
        {
          cwd: dir,
          input,
          env: { ...env, ...extra },
          maxBuffer: maxBytes,
          stdio: ['pipe', 'pipe', 'pipe'],
          timeout: 120000,
        },
      )
    } catch (e) {
      check(false, e.code === 'ENOBUFS' ? 'workspace_too_large' : 'workspace_git_failed')
    }
  }
  const text = (args) => decoder.decode(git(args)).trimEnd()
  const origin = text(['config', '--local', '--get', 'remote.origin.url'])
  check(
    /^(https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)/i.test(origin) &&
      github(origin.replace(/^(?:ssh:\/\/)?git@github\.com[:/]/i, '')) === repo,
    'workspace_repository_mismatch',
  )
  check(text(['branch', '--show-current']) !== 'factory-data', 'protected_workspace_branch')
  const head = text(['rev-parse', '--verify', 'HEAD^{commit}'])
  const commit = opts.commit && opts.commit !== 'HEAD' ? opts.commit : head
  check(sha.test(commit) && sha.test(head), 'invalid_local_commit')
  const objects = text(['rev-parse', '--path-format=absolute', '--git-path', 'objects'])
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mobile-index-'))
  try {
    git(['init', '--bare', '--quiet', '--template=', tmp])
    const scratch = {
      GIT_DIR: tmp,
      GIT_WORK_TREE: dir,
      GIT_INDEX_FILE: path.join(tmp, 'index'),
      GIT_ALTERNATE_OBJECT_DIRECTORIES: JSON.stringify(objects),
    }
    const isolated = (args, input) => git(args, scratch, input)
    check(isolated(['cat-file', '-t', base]).toString().trim() === 'commit', 'base_commit_required')
    let omitted = 0
    if (opts.commit) {
      check(
        isolated(['cat-file', '-t', commit]).toString().trim() === 'commit',
        'local_commit_required',
      )
      isolated(['read-tree', commit])
    } else {
      check(!git(['ls-files', '-u', '-z']).length, 'unresolved_workspace')
      check(
        !names(git(['ls-files', '-v', '-z'])).some((s) => /^[Sa-z] /.test(s)),
        'partial_workspace',
      )
      isolated(['update-index', '-z', '--index-info'], git(['ls-files', '--stage', '-z']))
      preserveLfs(dir, isolated)
      isolated(['add', '-u', '--', '.'])
      const untracked = new Set(names(git(['ls-files', '--others', '--exclude-standard', '-z'])))
      const include = opts.untracked ? [...untracked] : [...new Set(opts.include)]
      omitted = untracked.size - include.length
      for (const file of include) {
        check(untracked.has(file), 'untracked_file_not_found')
        safeFile(file)
        check(fs.lstatSync(path.join(dir, file)).isFile(), 'unsupported_workspace_file')
      }
      if (include.length)
        isolated(
          ['add', '--pathspec-from-file=-', '--pathspec-file-nul'],
          include.join('\0') + '\0',
        )
    }
    const tree = isolated(['write-tree']).toString().trim()
    const diff = ['diff', '--cached', '--no-ext-diff', '--no-textconv', '--no-renames']
    const changes = names(isolated([...diff, '--name-status', '-z', base, '--']))
    const files = []
    for (let i = 0; i < changes.length; i += 2) {
      const [status, file] = [changes[i], changes[i + 1]]
      // A deletion also includes the old contents in a binary patch.
      safeFile(file)
      files.push({ status, file })
    }
    const bytes = isolated([...diff, '--binary', '--full-index', base, '--'])
    check(
      !/^(?:new file mode|new mode|index \w+\.\.\w+) (?:120000|160000)$/m.test(
        bytes.toString('latin1'),
      ),
      'unsupported_workspace_link',
    )
    check(
      !/^\+.*(?:-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----|(?:gh[pousr]_|github_pat_|grok_|crsr_|sk-live-)[A-Za-z0-9_-]{24,})/m.test(
        bytes.toString('latin1'),
      ),
      'sensitive_workspace_content',
    )
    check(text(['rev-parse', '--verify', 'HEAD']) === head, 'workspace_head_changed')
    const workspace = {
      mode: opts.commit ? 'commit' : 'worktree',
      commit,
      tree,
      digest: sha256(bytes),
      bytes: bytes.length,
    }
    const fingerprint = sha256(JSON.stringify([repo, base, workspace]))
    if (opts.snapshot) check(fingerprint === opts.snapshot, 'workspace_changed_replan')
    return { bytes, workspace: { ...workspace, fingerprint }, files, omitted }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
}
