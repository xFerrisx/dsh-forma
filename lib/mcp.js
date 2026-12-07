/**
 * A minimal MCP stdio client for Sculta's JSON-RPC 2.0 server.
 *
 * Sculta uses newline-delimited JSON (not Content-Length framing). One client
 * owns one `sculta-mcp` process; requests are matched by id and may overlap.
 * The transport is injectable so framing and failure handling can be tested
 * without spawning a process (pipe creation is restricted in some sandboxes).
 */

import { spawn } from 'node:child_process'
import readline from 'node:readline'
import { ScultaError, truncate } from './errors.js'
import { abortError, killTree } from './process.js'

/** MCP protocol revision Sculta advertises. */
export const PROTOCOL_VERSION = '2024-11-05'

/** Client identity sent during initialize. */
export const CLIENT_INFO = Object.freeze({ name: 'dsh-forma', version: '2.0.0' })

export class McpClient {
  /**
   * @param {object} options
   * @param {object} options.launcher - `{ command, args, env, label }`.
   * @param {string} options.cwd
   * @param {object} options.env - full child environment.
   * @param {number} [options.timeoutMs]
   * @param {number} [options.maxStderrBytes]
   * @param {Function} [options.spawnImpl] - injectable spawn for tests.
   */
  constructor({ launcher, cwd, env, timeoutMs = 30_000, maxStderrBytes = 16_384, spawnImpl = spawn }) {
    this.launcher = launcher
    this.cwd = cwd
    this.env = env
    this.timeoutMs = timeoutMs
    this.maxStderrBytes = maxStderrBytes
    this.spawnImpl = spawnImpl
    this.pending = new Map()
    this.nextId = 0
    this.stderr = ''
    this.started = false
    this.disposed = false
    this.serverInfo = undefined
  }

  /** Start the server and complete the initialize handshake. */
  async start() {
    if (this.started) return this
    this.started = true
    let child
    try {
      child = this.spawnImpl(this.launcher.command, [...this.launcher.args], {
        cwd: this.cwd,
        env: this.env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        shell: false,
      })
    } catch (error) {
      this.started = false
      throw new ScultaError(`cannot start ${this.launcher.label}: ${error.message}`, {
        code: 'SPAWN_FAILED',
        cause: error,
      })
    }
    this.child = child

    this.exited = new Promise((resolve) => {
      child.once('error', (error) => {
        this.exitCause = error
        resolve({ code: null, signal: null })
      })
      child.once('close', (code, signal) => resolve({ code, signal }))
    })
    this.exited.then(({ code, signal }) => {
      this.started = false
      const detail = this.exitCause?.message ?? `exit ${code ?? 'unknown'}${signal === null ? '' : ` (${signal})`}`
      this.#rejectAll(new ScultaError(
        `sculta MCP server stopped (${detail})${this.stderr.trim() === '' ? '' : `: ${truncate(this.stderr.trim(), 800)}`}`,
        { code: 'MCP_EXITED', cause: this.exitCause },
      ))
    })

    child.stdin.on('error', (error) => this.#rejectAll(
      new ScultaError(`sculta MCP input closed: ${error.message}`, { code: 'MCP_IO', cause: error }),
    ))
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk) => {
      if (this.stderr.length < this.maxStderrBytes) {
        this.stderr = truncate(this.stderr + chunk, this.maxStderrBytes)
      }
    })

    this.lines = readline.createInterface({ input: child.stdout })
    this.lines.on('line', (line) => this.#handleLine(line))

    try {
      const result = await this.request('initialize', {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { ...CLIENT_INFO },
      })
      this.serverInfo = result?.serverInfo
      this.notify('notifications/initialized', {})
    } catch (error) {
      this.dispose()
      throw error
    }
    return this
  }

  /** Send one request and await its result. */
  async request(method, params, { timeoutMs = this.timeoutMs, signal } = {}) {
    if (this.disposed) throw new ScultaError('sculta MCP client is closed', { code: 'MCP_CLOSED' })
    if (signal?.aborted) throw abortError()
    await this.start()
    const id = ++this.nextId
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new ScultaError(`sculta MCP request "${method}" timed out after ${timeoutMs} ms`, { code: 'TIMEOUT' }))
      }, timeoutMs)
      timer.unref?.()
      const onAbort = () => {
        this.pending.delete(id)
        clearTimeout(timer)
        // A cancelled request leaves the server's state unknown; discard the process.
        this.dispose()
        reject(abortError())
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      this.pending.set(id, { resolve, reject, timer, onAbort, signal })
      this.#write({ jsonrpc: '2.0', id, method, params })
    })
  }

  /** Send a notification; delivery failures are reported through stderr. */
  notify(method, params) {
    if (this.disposed) return
    this.#write({ jsonrpc: '2.0', method, params })
  }

  /**
   * Call one MCP tool and normalize its content.
   * @returns {Promise<{text: string, images: Array<{data: Buffer, mimeType: string}>, raw: unknown}>}
   */
  async callTool(name, args, options) {
    const result = await this.request('tools/call', { name, arguments: args }, options)
    const blocks = Array.isArray(result?.content) ? result.content : []
    const text = blocks.filter(block => block?.type === 'text').map(block => block.text).join('\n')
    const images = blocks
      .filter(block => block?.type === 'image' && typeof block.data === 'string')
      .map(block => ({ data: Buffer.from(block.data, 'base64'), mimeType: block.mimeType ?? 'image/png' }))
    if (result?.isError === true) {
      throw new ScultaError(`sculta MCP ${name} failed: ${text === '' ? 'no diagnostic text' : text}`, { code: 'SCULTA_FAILED' })
    }
    return { text, images, raw: result }
  }

  /** Stop the server and reject anything still waiting. */
  dispose() {
    if (this.disposed) return
    this.disposed = true
    this.started = false
    this.#rejectAll(new ScultaError('sculta MCP client was closed', { code: 'MCP_CLOSED' }))
    try {
      this.lines?.close()
    } catch {
      // already closed
    }
    try {
      this.child?.stdin?.end()
    } catch {
      // already closed
    }
    killTree(this.child)
  }

  #write(payload) {
    try {
      this.child.stdin.write(`${JSON.stringify(payload)}\n`)
    } catch (error) {
      this.#rejectAll(new ScultaError(`cannot write to sculta MCP server: ${error.message}`, {
        code: 'MCP_IO',
        cause: error,
      }))
    }
  }

  #handleLine(line) {
    const text = line.trim()
    if (text === '') return
    let message
    try {
      message = JSON.parse(text)
    } catch {
      // Sculta writes diagnostics to stderr; ignore anything else on stdout.
      return
    }
    if (message?.id === undefined || message.id === null) return
    const entry = this.pending.get(message.id)
    if (entry === undefined) return
    this.pending.delete(message.id)
    clearTimeout(entry.timer)
    entry.signal?.removeEventListener('abort', entry.onAbort)
    if (message.error !== undefined) {
      entry.reject(new ScultaError(
        `sculta MCP error ${message.error?.code ?? ''}: ${message.error?.message ?? 'unknown error'}`.replace('  ', ' '),
        { code: 'MCP_ERROR' },
      ))
      return
    }
    entry.resolve(message.result)
  }

  #rejectAll(error) {
    for (const [id, entry] of this.pending) {
      this.pending.delete(id)
      clearTimeout(entry.timer)
      entry.signal?.removeEventListener('abort', entry.onAbort)
      entry.reject(error)
    }
  }
}
