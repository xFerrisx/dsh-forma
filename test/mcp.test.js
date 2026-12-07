import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { McpClient } from '../lib/mcp.js'

/**
 * A fake `sculta-mcp` child process: requests are parsed from stdin and answered
 * through `respond`. Only file-less streams are used, so the test never needs a pipe.
 */
function fakeChild(respond) {
  const child = new EventEmitter()
  child.stdout = new PassThrough()
  child.stderr = new PassThrough()
  child.stdin = new PassThrough()
  child.killed = false
  child.kill = () => {
    child.killed = true
    child.emit('close', null, 'SIGKILL')
  }
  let buffer = ''
  child.stdin.on('data', (chunk) => {
    buffer += chunk.toString('utf8')
    for (;;) {
      const index = buffer.indexOf('\n')
      if (index < 0) break
      const line = buffer.slice(0, index)
      buffer = buffer.slice(index + 1)
      if (line.trim() === '') continue
      respond(JSON.parse(line), child)
    }
  })
  return child
}

function send(child, message) {
  child.stdout.write(`${JSON.stringify(message)}\n`)
}

function clientFor(child, { timeoutMs = 2_000 } = {}) {
  return new McpClient({
    launcher: { command: 'fake-sculta-mcp', args: [], env: {}, label: 'fake sculta-mcp' },
    cwd: '.',
    env: {},
    timeoutMs,
    spawnImpl: () => child,
  })
}

function handshake(respond) {
  return (message, child) => {
    if (message.method === 'initialize') {
      send(child, { jsonrpc: '2.0', id: message.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'sculta-mcp', version: '0.4.6' } } })
      return
    }
    if (message.method === 'notifications/initialized') return
    respond(message, child)
  }
}

test('initialize completes and tools/call normalizes text and images', async () => {
  const png = Buffer.from('89504e470d0a1a0a', 'hex')
  const child = fakeChild(handshake((message, process) => {
    assert.equal(message.method, 'tools/call')
    send(process, {
      jsonrpc: '2.0',
      id: message.id,
      result: {
        content: [
          { type: 'text', text: 'OK [1.00ms] parts=1' },
          { type: 'image', data: png.toString('base64'), mimeType: 'image/png' },
        ],
        isError: false,
      },
    })
  }))
  const client = clientFor(child)
  try {
    const result = await client.callTool('eval', { code: 'a = box(1, 1, 1)' })
    assert.equal(client.serverInfo.version, '0.4.6')
    assert.equal(result.text, 'OK [1.00ms] parts=1')
    assert.equal(result.images.length, 1)
    assert.equal(result.images[0].mimeType, 'image/png')
    assert.deepEqual(result.images[0].data, png)
  } finally {
    client.dispose()
  }
})

test('split lines and non-JSON stdout are tolerated', async () => {
  const child = fakeChild(handshake((message, process) => {
    process.stdout.write('not-json\n')
    const payload = `${JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { content: [{ type: 'text', text: 'split ok' }] } })}\n`
    process.stdout.write(payload.slice(0, 15))
    process.stdout.write(payload.slice(15))
  }))
  const client = clientFor(child)
  try {
    const result = await client.callTool('inspect', {})
    assert.equal(result.text, 'split ok')
  } finally {
    client.dispose()
  }
})

test('an isError tool result becomes an actionable failure', async () => {
  const child = fakeChild(handshake((message, process) => {
    send(process, {
      jsonrpc: '2.0',
      id: message.id,
      result: { content: [{ type: 'text', text: 'ERR: syntax error at line 1' }], isError: true },
    })
  }))
  const client = clientFor(child)
  try {
    await assert.rejects(client.callTool('eval', { code: 'bad' }), /sculta MCP eval failed: ERR: syntax error/u)
  } finally {
    client.dispose()
  }
})

test('a JSON-RPC error is surfaced with its message', async () => {
  const child = fakeChild(handshake((message, process) => {
    send(process, { jsonrpc: '2.0', id: message.id, error: { code: -32602, message: 'bad params' } })
  }))
  const client = clientFor(child)
  try {
    await assert.rejects(client.request('tools/call', {}), /sculta MCP error -32602: bad params/u)
  } finally {
    client.dispose()
  }
})

test('a request times out with a TIMEOUT code', async () => {
  const child = fakeChild(handshake(() => {}))
  const client = clientFor(child)
  try {
    await assert.rejects(
      client.request('tools/call', {}, { timeoutMs: 40 }),
      (error) => error.code === 'TIMEOUT' && /timed out after 40 ms/u.test(error.message),
    )
  } finally {
    client.dispose()
  }
})

test('server exit rejects pending requests with MCP_EXITED', async () => {
  const child = fakeChild(handshake((message, process) => {
    if (message.method === 'tools/call') process.emit('close', 1, null)
  }))
  const client = clientFor(child)
  try {
    await assert.rejects(
      client.request('tools/call', {}),
      (error) => error.code === 'MCP_EXITED' && /stopped/u.test(error.message),
    )
  } finally {
    client.dispose()
  }
})

test('dispose closes the client and later requests fail fast', async () => {
  const child = fakeChild(handshake(() => {}))
  const client = clientFor(child)
  await client.start()
  client.dispose()
  assert.equal(child.killed, true)
  await assert.rejects(client.request('tools/call', {}), /closed/u)
})
