import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { snapshot } from '../skills/grok-mobile-testing/scripts/workspace.mjs'
import { options } from '../skills/grok-mobile-testing/scripts/targets.mjs'
import { bootstrap } from '../skills/grok-mobile-testing/scripts/mobile.mjs'

const repo = 'example-org/orbit'
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workspace-test-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const git = (...args) =>
    execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false', ...args], {
      cwd: dir,
      env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
    })
      .toString()
      .trim()
  const write = (file, data) => fs.writeFileSync(path.join(dir, file), data)
  git('init', '-q', '--template=')
  git('config', 'user.email', 'fixture@example.invalid')
  git('config', 'user.name', 'Fixture')
  git('remote', 'add', 'origin', 'git@github.com:' + repo + '.git')
  write('.gitignore', 'secret.ignored\n')
  write('first', 'base\n')
  write('remove', 'remove\n')
  git('add', '.')
  git('commit', '-qm', 'base')
  const base = git('rev-parse', 'HEAD')
  const make = (opts = {}) => snapshot(repo, base, { workspace: dir, ...opts })
  return { dir, git, write, base, make }
}

test('local source is explicit and submission must bind the reviewed snapshot', () => {
  const args = ['--workspace', '.', '--include', 'one', '--include', 'two', '--pr', '8']
  assert.deepEqual(options(args, false), {
    workspace: '.',
    include: ['one', 'two'],
    target: { pr: 8 },
  })
  assert.throws(() => options([...args, '--approved'], true), /review_snapshot_first/)
  assert.throws(() => options(['--include-untracked'], false), /workspace_root_required/)
  assert.throws(() => options([...args, '--commit', 'HEAD'], false), /conflicting/)
  assert.throws(() => options([...args, '--include-untracked'], false), /conflicting/)
  assert.throws(() => options([...args, '--snapshot', 'x'], false), /invalid_snapshot/)
  assert.equal(options([...args, '--snapshot', '1'.repeat(64), '--approved'], true).approved, true)
})

test('unpushed commits and working files round-trip as a standalone binary patch, preserving the source index', (t) => {
  const { dir, git, write, base, make } = fixture(t)
  const clean = make()
  assert.equal(clean.workspace.tree, git('rev-parse', 'HEAD^{tree}'))
  assert.equal(clean.bytes.length, 0)
  write('first', 'unpushed\n')
  git('commit', '-qam', 'unpublished')
  write('stage', 'staged\n')
  git('add', 'stage')
  write('stage', 'updated after staging\n')
  fs.unlinkSync(path.join(dir, 'remove'))
  write('new 文.bin', Buffer.from([0, 1, 2, 3, 255]))
  write('secret.ignored', 'private')
  const index = fs.readFileSync(path.join(dir, '.git/index'))
  const local = make({ commit: 'HEAD' })
  assert.equal(local.workspace.tree, git('rev-parse', 'HEAD^{tree}'))
  assert.deepEqual(
    local.files.map((e) => e.file),
    ['first'],
  )
  assert.deepEqual(
    make().files.map((e) => e.file),
    ['first', 'remove', 'stage'],
  )
  assert.equal(make().omitted, 1)
  const r = make({ include: ['new 文.bin'] })
  assert.deepEqual(r, make({ untracked: true, snapshot: r.workspace.fingerprint }))
  assert.deepEqual(index, fs.readFileSync(path.join(dir, '.git/index')))
  assert.equal(r.files.length, 4)
  assert.ok(!r.bytes.includes('private'))
  assert.throws(() => make({ include: ['secret.ignored'] }), /untracked_file_not_found/)
  assert.throws(() => make({ include: ['../escape'] }), /untracked_file_not_found/)
  const cmd = bootstrap({ sha: base, workspace: r.workspace }, base)
  const code = Buffer.from(cmd.split("'")[1], 'base64').toString()
  const request = JSON.parse(
    Buffer.from(code.match(/job=json.loads\(base64.b64decode\("([^"]+)"/)[1], 'base64'),
  )
  assert.deepEqual(request.workspace, r.workspace)
  assert(!JSON.stringify(request).includes('new 文.bin'))
  write('stage', 'changed again')
  assert.throws(
    () => make({ untracked: true, snapshot: r.workspace.fingerprint }),
    /workspace_changed/,
  )
  git('reset', '--hard', base)
  fs.unlinkSync(path.join(dir, 'new 文.bin'))
  execFileSync('git', ['apply', '--index', '--binary'], { cwd: dir, input: r.bytes })
  assert.equal(git('write-tree'), r.workspace.tree)
  assert.equal(fs.readFileSync(path.join(dir, 'stage'), 'utf8'), 'updated after staging\n')
})

test('refuses a different repository, secret files, links and unresolved inputs', (t) => {
  const { dir, base, write, make } = fixture(t)
  assert.throws(() => snapshot('other/repo', base, { workspace: dir }), /repository_mismatch/)
  write('.env.local', 'dummy')
  assert.throws(() => make({ untracked: true }), /sensitive_workspace_path/)
  fs.symlinkSync('first', path.join(dir, 'link'))
  assert.throws(() => make({ include: ['link'] }), /unsupported_workspace_file/)
  fs.unlinkSync(path.join(dir, 'first'))
  fs.symlinkSync('remove', path.join(dir, 'first'))
  assert.throws(() => make(), /unsupported_workspace_link/)
})

test('local hooks and filters never run during capture', (t) => {
  const { dir, git, make, write } = fixture(t)
  write('.gitattributes', 'first filter=private\n')
  write('first', 'a local change')
  git('config', 'filter.private.clean', 'touch touched && cat')
  git('config', 'core.fsmonitor', 'touch monitored')
  assert.equal(make().files[0].file, 'first')
  for (const f of ['touched', 'monitored']) assert(!fs.existsSync(path.join(dir, f)))
})

test('an unchanged materialized LFS file contributes no bytes and drift fails closed', (t) => {
  const { git, make, write } = fixture(t)
  write('.gitattributes', 'asset filter=lfs -text\n')
  write(
    'asset',
    'version https://git-lfs.github.com/spec/v1\noid sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad\nsize 3\n',
  )
  git('add', '.gitattributes', 'asset')
  git('commit', '-qm', 'pointer')
  const expected = make({ commit: 'HEAD' })
  write('asset', 'abc')
  assert.equal(make().workspace.tree, expected.workspace.tree)
  write('asset', 'def')
  assert.throws(() => make(), /unsupported_lfs_change/)
})

test('production sources and credential files cannot enter a snapshot', (t) => {
  const { dir, git, write, make } = fixture(t)
  write('auth.json', 'fixture')
  assert.throws(() => make({ include: ['auth.json'] }), /sensitive_workspace_path/)
  git('add', 'auth.json')
  git('commit', '-qm', 'fixture only')
  const base = git('rev-parse', 'HEAD')
  fs.unlinkSync(path.join(dir, 'auth.json'))
  assert.throws(() => snapshot(repo, base, { workspace: dir }), /sensitive_workspace_path/)
  git('checkout', '-qb', 'factory-data')
  assert.throws(() => make(), /protected_workspace_branch/)
})
