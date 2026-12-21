'use strict'
// Restrict Metro's Node server, including options-object listen calls.
const net = require('node:net')
const listen = net.Server.prototype.listen
net.Server.prototype.listen = function (...args) {
  const first = args[0]
  if (first && typeof first === 'object' && Number(first.port) === 8081) {
    args[0] = { ...first, host: '127.0.0.1' }
  } else if (Number(first) === 8081) {
    if (typeof args[1] === 'string') args[1] = '127.0.0.1'
    else args.splice(1, 0, '127.0.0.1')
  }
  return listen.apply(this, args)
}
