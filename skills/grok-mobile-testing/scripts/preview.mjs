import { randomBytes, privateDecrypt, timingSafeEqual } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import http from 'node:http'
import { check, sha256 } from './policy.mjs'
import { load, save, read } from './runtime.mjs'

export function ticket(message, key, job, upload = false) {
  check(typeof message === 'string' && /^[A-Za-z0-9+/]{512}$/.test(message), 'invalid_ticket')
  const value = JSON.parse(
    privateDecrypt({ key, oaepHash: 'sha256' }, Buffer.from(message, 'base64')),
  )
  check(
    /^[a-z0-9-]{6,63}\.trycloudflare\.com$/.test(value.host) &&
      /^AAAAC3NzaC1lZDI1NTE5AAAAI[A-Za-z0-9+/]{43}$/.test(value.pub) &&
      value.id === job.id &&
      (upload ? value.upload === true : value.upload === undefined) &&
      Number.isSafeInteger(value.until) &&
      value.until <= job.deadline &&
      value.until > Date.now() / 1000,
    'invalid_ticket',
  )
  return value
}
export function browserAllowed(req, host, digest) {
  const h = req.headers
  if (
    h.host !== host ||
    (h.origin && h.origin !== 'http://' + host) ||
    (h['sec-fetch-site'] && !['none', 'same-origin'].includes(h['sec-fetch-site'])) ||
    !/^\/(?!\/)/.test(req.url) ||
    /[\x00-\x1f\\]/.test(req.url) ||
    ((!['GET', 'HEAD'].includes(req.method) || h.upgrade) && h.origin !== 'http://' + host)
  )
    return false
  const cookie = h.cookie?.match(/(?:^|; *)mobile=([0-9a-f]{64})(?:;|$)/)?.[1]
  return !!cookie && !!digest && timingSafeEqual(Buffer.from(sha256(cookie)), Buffer.from(digest))
}
export function forwardHeaders(h, remote) {
  const next = { host: remote, origin: 'http://' + remote }
  for (const key of [
    'accept',
    'content-type',
    'content-length',
    'range',
    'user-agent',
    'accept-language',
  ])
    if (h[key]) next[key] = h[key]
  return next
}
function connection(info, privateKey, username, exit, WS = load('ws')) {
  const { Client } = load('ssh2')
  const relay = new WS('wss://' + info.host + '/', {
    handshakeTimeout: 12000,
    perMessageDeflate: false,
    followRedirects: false,
  })
  const ssh = new Client()
  relay.once('open', () => {
    const sock = WS.createWebSocketStream(relay)
    sock.setKeepAlive = sock.setNoDelay = () => sock
    sock.on('error', exit)
    ssh.connect({
      sock,
      username,
      privateKey,
      readyTimeout: 10000,
      keepaliveInterval: 10000,
      hostVerifier: (key) => key.equals(Buffer.from(info.pub, 'base64')),
    })
  })
  return { relay, ssh }
}

export function upload(info, privateKey, patch, WS) {
  return new Promise((resolve, reject) => {
    const { relay, ssh } = connection(info, privateKey, 'snapshot', failed, WS)
    const timer = setTimeout(failed, Math.min(120000, Math.max(1, info.until * 1000 - Date.now())))
    let done = false
    function finish(ok) {
      if (done) return
      done = true
      clearTimeout(timer)
      if (ok) resolve()
      else reject(Object.assign(new Error('upload_failed'), { safe: 'upload_failed_resume_watch' }))
      ssh.end()
      relay.terminate()
    }
    function failed() {
      finish(false)
    }
    relay.on('error', failed).on('close', failed)
    ssh.on('error', failed).on('close', failed)
    ssh.once('ready', () => {
      ssh.exec('snapshot', (err, stream) => {
        if (err) return failed()
        let reply = ''
        stream
          .on('error', failed)
          .on('data', (chunk) => {
            reply += chunk.toString()
            if (reply.length > 64) failed()
          })
          .on('end', () => finish(reply === sha256(patch)))
        stream.end(patch)
      })
    })
  })
}

export function serve(dir, job, info, privateKey) {
  const WS = load('ws')
  const port = job.os === 'ios' ? 3200 : 3300
  const remote = '127.0.0.1:' + port
  const { relay, ssh } = connection(info, privateKey, 'viewer', exit)
  let host,
    paired,
    attempts = 0
  const pending = new Map()
  const gate = path.join(dir, 'approve')
  function exit() {
    if (!host && Date.now() / 1000 < info.until && !fs.existsSync(path.join(dir, 'stop'))) {
      console.log(JSON.stringify({ error: 'relay_unavailable_before_pairing' }))
      process.exit(1)
    }
    for (const file of ['keys', 'approve', 'ticket'])
      try {
        fs.unlinkSync(path.join(dir, file))
      } catch {}
    try {
      fs.unlinkSync(path.join(dir, 'live'))
    } catch {}
    try {
      ssh.end()
      relay.terminate()
    } catch {}
    process.exit(0)
  }
  const tunnel = new http.Agent({ keepAlive: false })
  tunnel.createConnection = (_, cb) => {
    ssh.forwardOut('127.0.0.1', 0, '127.0.0.1', port, (err, stream) => {
      if (err) return cb(err)
      stream.setNoDelay = stream.setKeepAlive = stream.setTimeout = () => stream
      cb(null, stream)
    })
  }
  const server = http.createServer((req, res) => {
    const deny = () => {
      res.writeHead(403)
      res.end()
    }
    if (
      !paired &&
      req.method === 'GET' &&
      req.headers.host === host &&
      req.url === '/' &&
      req.headers['sec-fetch-site'] === 'none' &&
      req.headers['sec-fetch-dest'] === 'document'
    ) {
      if (++attempts > 10) return deny()
      const challenge = randomBytes(32).toString('hex')
      const code = sha256(challenge).slice(0, 12)
      pending.set(code, { digest: sha256(challenge), expires: Date.now() + 120000 })
      res.writeHead(200, {
        'content-type': 'text/plain; charset=utf-8',
        'cache-control': 'no-store',
        'x-frame-options': 'DENY',
        'referrer-policy': 'no-referrer',
        'set-cookie': 'mobile=' + challenge + '; Path=/; HttpOnly; SameSite=Strict',
      })
      return res.end(
        'Pair this browser using code ' + code + ' and reload. The code expires in two minutes.',
      )
    }
    if (!browserAllowed(req, host, paired)) return deny()
    const target = http.request(
      {
        host: '127.0.0.1',
        port,
        agent: tunnel,
        path: req.url,
        method: req.method,
        headers: forwardHeaders(req.headers, remote),
      },
      (reply) => {
        const headers = {
          'cache-control': 'no-store',
          'referrer-policy': 'no-referrer',
          'x-frame-options': 'DENY',
          'content-security-policy':
            "frame-ancestors 'none'; base-uri 'none'; form-action 'self'; connect-src 'self' ws://" +
            host,
        }
        for (const name of [
          'content-type',
          'content-length',
          'content-range',
          'accept-ranges',
          'content-encoding',
          'cross-origin-opener-policy',
          'cross-origin-embedder-policy',
        ])
          if (reply.headers[name]) headers[name] = reply.headers[name]
        res.writeHead(reply.statusCode, headers)
        reply.pipe(res)
        reply.on('error', () => res.destroy())
      },
    )
    target.on('error', () => {
      if (!res.headersSent) res.writeHead(502)
      res.end()
    })
    res.once('close', () => target.destroy())
    req.pipe(target)
  })
  const upgrade = new WS.WebSocketServer({
    noServer: true,
    perMessageDeflate: false,
    maxPayload: 16777216,
  })
  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => socket.destroy())
    if (!browserAllowed(req, host, paired)) return socket.destroy()
    const backend = new WS('ws://' + remote + req.url, {
      agent: tunnel,
      origin: 'http://' + remote,
      handshakeTimeout: 15000,
      perMessageDeflate: false,
      maxPayload: 16777216,
    })
    backend.on('error', () => socket.destroy())
    socket.once('close', () => backend.terminate())
    backend.once('open', () =>
      upgrade.handleUpgrade(req, socket, head, (front) => {
        for (const [a, b] of [
          [front, backend],
          [backend, front],
        ]) {
          a.on('message', (data, binary) => {
            if (b.readyState !== WS.OPEN || b.bufferedAmount > 16777216) return a.terminate()
            b.send(data, { binary })
          })
          a.on('error', () => b.terminate()).on('close', () => b.terminate())
        }
      }),
    )
  })
  setInterval(() => {
    if (Date.now() / 1000 >= info.until || fs.existsSync(path.join(dir, 'stop'))) exit()
    if (!paired && pending.size && fs.existsSync(gate)) {
      const code = read(gate).code
      fs.unlinkSync(gate)
      if (pending.has(code) && Date.now() <= pending.get(code).expires) {
        paired = pending.get(code).digest
        pending.clear()
        save(dir, 'live', { url: 'http://' + host + '/', until: info.until, paired: true })
      }
    }
  }, 300)
  process.once('SIGTERM', exit).once('SIGINT', exit)
  relay.on('error', exit).on('close', exit)
  ssh.on('error', exit).on('close', exit)
  server.on('error', exit)
  ssh.once('ready', () =>
    server.listen(0, '127.0.0.1', () => {
      host = job.id + '.localhost:' + server.address().port
      save(dir, 'live', { url: 'http://' + host + '/', until: info.until, paired: false })
      console.log(JSON.stringify(read(path.join(dir, 'live'))))
    }),
  )
}
