'use strict'
// Cloud-only single-destination SSH server inside a WebSocket transport.
const ssh = require('ssh2')
const net = require('node:net')
const ws = require('ws')
const crypto = require('node:crypto')
const { spawn } = require('node:child_process')
const { readFileSync, writeFileSync } = require('node:fs')
const conf = JSON.parse(readFileSync(0, 'utf8'))
const { id, publicKey, viewer, os, deadline } = conf
const receiving = process.argv[2] === 'receive'
const port = os === 'ios' ? 3200 : 3300
if (
  !['receive', 'preview'].includes(process.argv[2]) ||
  (receiving &&
    (!Number.isSafeInteger(conf.workspace?.bytes) ||
      conf.workspace.bytes < 1 ||
      conf.workspace.bytes > 64 * 1024 * 1024 ||
      !/^[a-f0-9]{64}$/.test(conf.workspace.digest))) ||
  !['ios', 'android'].includes(os) ||
  !Number.isSafeInteger(deadline) ||
  deadline <= Date.now() / 1000
)
  process.exit(2)
const until = Math.min(deadline, Math.floor(Date.now() / 1000) + 900)
const key = ssh.utils.parseKey(viewer)
const host = ssh.utils.generateKeyPairSync('ed25519')
// The upload server accepts exactly one fixed-size patch. It cannot forward
// ports or start a command, and exits before the project can run any code.
let received = false
function receive(session) {
  session.on('error', () => {})
  session.on('exec', (accept, reject, request) => {
    if (request.command !== 'snapshot' || received) return reject()
    const stream = accept()
    const chunks = []
    let length = 0
    stream.on('error', () => {})
    stream.on('data', (chunk) => {
      length += chunk.length
      if (length > conf.workspace.bytes) return stream.destroy()
      chunks.push(chunk)
    })
    stream.on('end', () => {
      if (received || length !== conf.workspace.bytes) return stream.destroy()
      const patch = Buffer.concat(chunks)
      const digest = crypto.createHash('sha256').update(patch).digest('hex')
      if (digest !== conf.workspace.digest) return stream.destroy()
      writeFileSync('workspace.patch', patch, { flag: 'wx', mode: 0o600 })
      received = true
      stream.end(digest)
      setTimeout(() => finish(0), 1200)
    })
  })
}
let finish
const server = new ssh.Server({ hostKeys: [host.private], readyTimeout: 8000 }, (client) => {
  client
    .on('error', () => {})
    .on('authentication', (auth) => {
      if (
        auth.method !== 'publickey' ||
        auth.username !== (receiving ? 'snapshot' : 'viewer') ||
        !auth.key.data.equals(key.getPublicSSH())
      )
        return auth.reject(['publickey'])
      if (!auth.signature || key.verify(auth.blob, auth.signature) === true) auth.accept()
      else auth.reject()
    })
    .on('ready', () => {
      client
        .on('session', (accept, deny) => (receiving ? receive(accept()) : deny()))
        .on('tcpip', (accept, deny, dest) => {
          if (receiving || dest.destIP !== '127.0.0.1' || dest.destPort !== port) return deny()
          const socket = net.connect(port, '127.0.0.1')
          let channel
          socket
            .once('connect', () => {
              channel = accept()
              if (!channel) return socket.destroy()
              channel.on('error', () => socket.destroy()).on('close', () => socket.destroy())
              channel.pipe(socket).pipe(channel)
            })
            .on('error', () => (channel ? channel.destroy() : deny()))
        })
    })
})
const gateway = new ws.WebSocketServer({
  host: '127.0.0.1',
  port: 0,
  perMessageDeflate: false,
  maxPayload: 1048576,
})
gateway.on('connection', (s) => {
  if (gateway.clients.size > 10) return s.terminate()
  const stream = ws.createWebSocketStream(s)
  stream.on('error', () => {})
  stream.setKeepAlive = stream.setNoDelay = () => stream
  server.injectSocket(stream)
})
gateway.on('listening', () => {
  const sub = spawn(
    './cloudflared',
    ['tunnel', '--no-autoupdate', '--url', 'http://127.0.0.1:' + gateway.address().port],
    { stdio: ['ignore', 'ignore', 'pipe'], env: { PATH: process.env.PATH, HOME: process.cwd() } },
  )
  let sent = false,
    tail = ''
  const end = (finish = (code) => {
    sub.kill('SIGTERM')
    process.exit(code)
  })
  sub.stderr.on('data', (chunk) => {
    if (sent) return
    tail = (tail + chunk.toString()).slice(-8192)
    const match = tail.match(/https:\/\/([a-z0-9-]{6,63}\.trycloudflare\.com)(?:\s|\/)/)
    if (!match) return
    const value = JSON.stringify({
      id,
      ...(receiving ? { upload: true } : {}),
      host: match[1],
      pub: host.public.split(' ')[1],
      until,
    })
    const box = crypto.publicEncrypt({ key: publicKey, oaepHash: 'sha256' }, Buffer.from(value))
    sent = true
    console.log('GMT1 ' + id + (receiving ? ' upload ' : ' ticket ') + box.toString('base64'))
  })
  sub.on('error', () => end(2)).on('exit', () => process.exit(2))
  process.on('SIGTERM', () => end(1))
  setTimeout(() => {
    if (!sent) end(3)
  }, 40000)
  setTimeout(() => end(receiving && !received ? 4 : 0), Math.max(1, until * 1000 - Date.now()))
})
