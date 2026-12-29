import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { generateKeyPairSync, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { kit, runtime, load } from '../skills/grok-mobile-testing/scripts/runtime.mjs'
import { parsePage } from '../skills/grok-mobile-testing/scripts/mobile.mjs'
import { ticket, upload } from '../skills/grok-mobile-testing/scripts/preview.mjs'
import { sha256 } from '../skills/grok-mobile-testing/scripts/policy.mjs'

test(
  'authenticated upload pins both ends and accepts one exact patch over a loopback WebSocket',
  {
    skip: !fs.existsSync(path.join(runtime, '.ready')),
    timeout: 30000,
  },
  async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'upload-test-'))
    const WS = load('ws')
    class LocalWS extends WS {
      constructor(url, options) {
        assert.equal(url, 'wss://fixture-test.trycloudflare.com/')
        super(fs.readFileSync(path.join(dir, 'endpoint'), 'utf8').replace(/^http/, 'ws'), options)
      }
    }
    const kp = () => load('ssh2').utils.generateKeyPairSync('ed25519')
    const client = kp()
    const pair = generateKeyPairSync('rsa', { modulusLength: 3072 })
    const patch = randomBytes(3 * 1024 * 1024)
    const job = {
      os: 'ios',
      id: 'c'.repeat(24),
      deadline: Math.floor(Date.now() / 1000) + 26,
      workspace: { bytes: patch.length, digest: sha256(patch) },
      publicKey: pair.publicKey.export({ format: 'pem', type: 'spki' }),
      viewer: client.public,
    }
    fs.writeFileSync(
      path.join(dir, 'cloudflared'),
      '#!/bin/sh\nfor arg in "$@"; do :; done\nprintf %s "$arg" > endpoint\necho " https://fixture-test.trycloudflare.com " >&2\nexec sleep 26\n',
      { mode: 0o700 },
    )
    const relay = spawn(process.execPath, [path.join(kit, 'scripts/relay.cjs'), 'receive'], {
      cwd: dir,
      env: { PATH: process.env.PATH, NODE_PATH: path.join(runtime, 'node_modules') },
      stdio: ['pipe', 'pipe', 'inherit'],
    })
    const exit = once(relay, 'exit')
    t.after(async () => {
      relay.kill()
      await exit
      fs.rmSync(dir, { recursive: true, force: true })
    })
    relay.stdin.end(JSON.stringify(job))
    const [line] = await once(relay.stdout, 'data')
    const { uploadTicket, envelope } = parsePage(line.toString(), job.id)
    assert.equal(envelope, undefined)
    assert.throws(() => ticket(uploadTicket, pair.privateKey, job), /invalid_ticket/)
    const info = ticket(uploadTicket, pair.privateKey, job, true)
    await assert.rejects(
      upload({ ...info, pub: kp().public.split(' ')[1] }, client.private, patch, LocalWS),
    )
    await assert.rejects(upload(info, kp().private, patch, LocalWS))
    const wrong = Buffer.from(patch)
    wrong[0] ^= 1
    await assert.rejects(upload(info, client.private, wrong, LocalWS))
    assert.ok(!fs.existsSync(path.join(dir, 'workspace.patch')))
    await upload(info, client.private, patch, LocalWS)
    assert.equal((await exit)[0], 0)
    const file = path.join(dir, 'workspace.patch')
    assert.equal(fs.statSync(file).mode & 0o777, 0o600)
    assert.ok(fs.readFileSync(file).equals(patch))
  },
)
