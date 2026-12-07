/**
 * Error types and model-facing message helpers for dsh-forma.
 *
 * Tool bodies throw `FormaError`; the harness renders a thrown error as
 * `Error: <message>`, so each message states what failed, which runtime was
 * used, and the next action. Long process output is truncated here, never in
 * the session log.
 */

/** A failure with a stable code the tool layer can branch on. */
export class FormaError extends Error {
  /**
   * @param {string} message - model-facing message.
   * @param {object} [options]
   * @param {string} [options.code] - stable failure code, e.g. `TIMEOUT`.
   * @param {number} [options.exitCode] - forma process exit code when known.
   * @param {unknown} [options.cause] - underlying error.
   */
  constructor(message, { code = 'FORMA_ERROR', exitCode, cause } = {}) {
    super(message, cause === undefined ? undefined : { cause })
    this.name = 'FormaError'
    this.code = code
    if (exitCode !== undefined) this.exitCode = exitCode
  }
}

/** A configuration problem; thrown while the plugin activates. */
export class ConfigError extends Error {
  constructor(message) {
    super(`dsh-forma config: ${message}`)
    this.name = 'ConfigError'
    this.code = 'INVALID_CONFIG'
  }
}

/** A rejected path; thrown before forma starts. */
export class PathError extends FormaError {
  constructor(message) {
    super(message, { code: 'PATH_REJECTED' })
    this.name = 'PathError'
  }
}

/** Keep a message inside a token budget without splitting a surrogate pair. */
export function truncate(text, maxBytes) {
  const value = typeof text === 'string' ? text : String(text ?? '')
  if (Buffer.byteLength(value, 'utf8') <= maxBytes) return value
  const buffer = Buffer.from(value, 'utf8')
  let cut = Math.max(0, maxBytes - 40)
  while (cut > 0 && (buffer[cut] & 0xc0) === 0x80) cut -= 1
  return `${buffer.subarray(0, cut).toString('utf8')}\n…[truncated ${buffer.length - cut} bytes]`
}

/** The first meaningful line of forma stderr/stdout output. */
export function firstLine(text, maxLength = 600) {
  const lines = String(text ?? '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map(line => line.trim())
    .filter(line => line !== '' && !line.startsWith('Assertion failed') && !line.startsWith('node:'))
  const line = lines[0] ?? ''
  return line.length > maxLength ? `${line.slice(0, maxLength)}…` : line
}

/**
 * Turn a forma failure into an actionable message.
 * @param {string} verb - operation label, such as `eval`.
 * @param {object} failure
 * @param {number} [failure.exitCode]
 * @param {string} [failure.stderr]
 * @param {string} [failure.stdout]
 * @param {string} [failure.error] - forma's own JSON `error` field.
 * @param {string} failure.runtime - runtime label for diagnostics.
 */
export function formatFailure(verb, { exitCode, stderr, stdout, error, runtime }) {
  const detail = firstLine(error ?? stderr ?? stdout) || 'forma produced no diagnostic output'
  const location = exitCode === undefined ? '' : ` (exit ${exitCode}${exitCode === 3 ? ', strict invariant check' : ''})`
  const head = `forma ${verb} failed${location}: ${detail}`
  const hint = hintFor(detail)
  return hint === '' ? head : `${head}.${hint}`
}

/** Actionable suffix for a failure detail, also used for MCP tool errors. */
export function failureHint(detail) {
  return hintFor(String(detail ?? ''))
}

/** Actionable suffix for the failure classes users hit most. */
function hintFor(detail) {
  if (/filesystem import disabled|sandboxed mode/i.test(detail)) {
    return ' The WASM forma runtime cannot read host files. Configure a native forma binary with forma.binaryPath, or use forma_eval with a Forma-Pipe script that builds the geometry instead of importing it.'
  }
  if (/unknown flag|invalid cli|unknown subcommand/i.test(detail)) {
    return ' The configured forma runtime is too old or is not forma. Check forma.binaryPath and the forma version (0.4.x is expected).'
  }
  if (/ENOENT|not found|no such file/i.test(detail)) {
    return ' Check the path, and confirm forma.binaryPath (or the npm forma-3d package) is installed.'
  }
  if (/timed out|ETIMEDOUT/i.test(detail)) {
    return ' Increase forma.timeoutMs or reduce the scene size.'
  }
  if (/strict|watertight|non-manifold|manifold/i.test(detail)) {
    return ' Fix the geometry, or pass strict=false if a non-manifold result is acceptable.'
  }
  return ''
}
