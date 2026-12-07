/**
 * Locate a sculta runtime and run it with file-backed stdio.
 *
 * CLI calls are non-interactive, so stdout and stderr are redirected to files
 * instead of pipes: the child inherits ordinary file handles, which works in
 * restricted environments that forbid pipe creation. The same runner is used
 * for a native `sculta` binary, a local `sculta-3d` npm install, and npx.
 */

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import { promises as fsp } from 'node:fs'
import path from 'node:path'
import { ScultaError, formatFailure } from './errors.js'

const isWindows = process.platform === 'win32'
const PATH_EXTENSIONS = isWindows
  ? (process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean).map(ext => ext.toLowerCase())
  : ['']

/** Environment entries that are never worth carrying into a modeling subprocess. */
const SCRUBBED_ENV = Object.freeze([
  'npm_config_argv',
  'npm_config_cache',
  'npm_config_prefix',
  'npm_config_user_agent',
  'npm_package_name',
  'npm_package_version',
  'INIT_CWD',
])

/**
 * Find the first executable matching a bare name on PATH.
 * @param {string} name - binary name, without an extension on Windows.
 * @returns {string | undefined} absolute path.
 */
export function findOnPath(name) {
  const pathValue = process.env.PATH ?? process.env.Path ?? ''
  const directories = pathValue.split(path.delimiter).filter(entry => entry !== '')
  for (const directory of directories) {
    for (const extension of PATH_EXTENSIONS) {
      const candidate = path.join(directory, `${name}${extension}`)
      try {
        if (fs.statSync(candidate).isFile()) return candidate
      } catch {
        // not found in this directory
      }
    }
  }
  return undefined
}

/** The Node-compatible executable to run `.mjs` entry points. */
export function nodeRuntime(config) {
  if (config.nodePath !== '') return { command: config.nodePath, env: {}, label: config.nodePath }
  if (process.versions.electron === undefined) {
    return { command: process.execPath, env: {}, label: process.execPath }
  }
  const found = findOnPath('node')
  if (found !== undefined) return { command: found, env: {}, label: found }
  return { command: process.execPath, env: { ELECTRON_RUN_AS_NODE: '1' }, label: process.execPath }
}

/**
 * Locate npm's `npx-cli.js` so npx can be spawned without a shell.
 * @param {object} config
 * @returns {string | undefined}
 */
export function findNpxCli(config) {
  const candidates = []
  const node = nodeRuntime(config)
  const nodeDirectory = path.dirname(node.command)
  candidates.push(path.join(nodeDirectory, 'node_modules', 'npm', 'bin', 'npx-cli.js'))
  candidates.push(path.join(nodeDirectory, '..', 'lib', 'node_modules', 'npm', 'bin', 'npx-cli.js'))
  const onPath = findOnPath('node')
  if (onPath !== undefined && path.dirname(onPath) !== nodeDirectory) {
    candidates.push(path.join(path.dirname(onPath), 'node_modules', 'npm', 'bin', 'npx-cli.js'))
  }
  if (process.env.npm_execpath) {
    candidates.push(path.join(path.dirname(process.env.npm_execpath), 'npx-cli.js'))
  }
  const appData = process.env.APPDATA
  if (isWindows && appData) candidates.push(path.join(appData, 'npm', 'node_modules', 'npm', 'bin', 'npx-cli.js'))
  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate).isFile()) return candidate
    } catch {
      // try the next candidate
    }
  }
  return undefined
}

/** The local sculta-3d module entry for a workspace, when one is installed. */
export function localScultaModule(workspaceRoot) {
  const entry = path.join(workspaceRoot, 'node_modules', 'sculta-3d', 'bin', 'sculta.mjs')
  try {
    return fs.statSync(entry).isFile() ? entry : undefined
  } catch {
    return undefined
  }
}

function binaryLauncher(command) {
  return { kind: 'binary', command, args: [], env: {}, label: `binary ${command}` }
}

function nodeLauncher(config, script) {
  const node = nodeRuntime(config)
  return {
    kind: 'node',
    command: node.command,
    args: [script],
    env: node.env,
    label: `node ${script}`,
  }
}

function npxLauncher(config) {
  if (!config.allowNetwork) {
    // `--offline` keeps npx on the local cache; the failure message names the setting.
  }
  const npxCli = findNpxCli(config)
  if (npxCli === undefined) {
    throw new ScultaError(
      'could not locate npm\'s npx-cli.js for the npx runtime. Set sculta.binaryPath to a native sculta executable, ' +
        'or sculta.nodeScript to a local sculta-3d/bin/sculta.mjs.',
      { code: 'RUNTIME_NOT_FOUND' },
    )
  }
  const node = nodeRuntime(config)
  const args = [npxCli, '-y']
  if (!config.allowNetwork) args.push('--offline')
  args.push('-p', config.npxPackage, 'sculta')
  return {
    kind: 'npx',
    command: node.command,
    args,
    env: node.env,
    label: `npx ${config.npxPackage}`,
  }
}

/**
 * Resolve the CLI launcher for a workspace.
 * @param {object} config - normalized plugin config.
 * @param {string} workspaceRoot - absolute session workspace root.
 * @returns {{kind: string, command: string, args: string[], env: object, label: string}}
 */
export function resolveCliLauncher(config, workspaceRoot) {
  const tried = []
  if (config.binaryPath !== '') {
    if (!fs.existsSync(config.binaryPath)) {
      throw new ScultaError(`sculta.binaryPath "${config.binaryPath}" does not exist`, { code: 'RUNTIME_NOT_FOUND' })
    }
    return binaryLauncher(config.binaryPath)
  }
  if (config.runtime === 'binary' || config.runtime === 'auto') {
    const found = findOnPath('sculta')
    if (found !== undefined) return binaryLauncher(found)
    tried.push('PATH "sculta"')
  }
  if (config.runtime === 'node' || config.runtime === 'auto') {
    const script = config.nodeScript !== '' ? config.nodeScript : localScultaModule(workspaceRoot)
    if (script !== undefined) {
      if (!fs.existsSync(script)) {
        throw new ScultaError(`sculta.nodeScript "${script}" does not exist`, { code: 'RUNTIME_NOT_FOUND' })
      }
      return nodeLauncher(config, script)
    }
    tried.push(`"${path.join(workspaceRoot, 'node_modules', 'sculta-3d', 'bin', 'sculta.mjs')}"`)
  }
  if (config.runtime === 'npx' || config.runtime === 'auto') {
    return npxLauncher(config)
  }
  throw new ScultaError(
    `no sculta runtime is available. Set sculta.binaryPath to a native sculta executable, or install sculta-3d ` +
      `(npm install sculta-3d) in the workspace. Looked for ${tried.join(', ')}.`,
    { code: 'RUNTIME_NOT_FOUND' },
  )
}

/**
 * Resolve the MCP server launcher.
 * @param {object} config
 * @param {string} workspaceRoot
 * @param {ReturnType<typeof resolveCliLauncher>} cliLauncher
 */
export function resolveMcpLauncher(config, workspaceRoot, cliLauncher) {
  if (config.mcpCommand !== '') {
    if (!fs.existsSync(config.mcpCommand)) {
      throw new ScultaError(`sculta.mcpCommand "${config.mcpCommand}" does not exist`, { code: 'RUNTIME_NOT_FOUND' })
    }
    if (/\.(?:mjs|cjs|js)$/iu.test(config.mcpCommand)) return nodeLauncher(config, config.mcpCommand)
    return { kind: 'binary', command: config.mcpCommand, args: [], env: {}, label: `binary ${config.mcpCommand}` }
  }
  if (cliLauncher.kind === 'npx') {
    const args = [...cliLauncher.args]
    args[args.length - 1] = 'sculta-mcp'
    return { ...cliLauncher, args, label: `${cliLauncher.label} (mcp)` }
  }
  if (cliLauncher.kind === 'node') {
    const mcpScript = path.join(path.dirname(cliLauncher.args[0]), 'sculta-mcp.mjs')
    if (fs.existsSync(mcpScript)) return nodeLauncher(config, mcpScript)
  }
  if (cliLauncher.kind === 'binary') {
    const directory = path.dirname(cliLauncher.command)
    const names = isWindows ? ['sculta-mcp.exe', 'sculta-mcp.cmd', 'sculta-mcp'] : ['sculta-mcp']
    for (const name of names) {
      const candidate = path.join(directory, name)
      if (fs.existsSync(candidate) && !/\.cmd$/iu.test(candidate)) return binaryLauncher(candidate)
    }
    const found = findOnPath('sculta-mcp')
    if (found !== undefined) return binaryLauncher(found)
  }
  throw new ScultaError(
    'could not locate sculta-mcp for the mcp transport. Set sculta.mcpCommand to sculta-mcp or its sculta-mcp.mjs, ' +
      'or use transport: "cli".',
    { code: 'RUNTIME_NOT_FOUND' },
  )
}

/** A clean environment for a sculta child process. */
export function childEnvironment(config) {
  const env = {}
  for (const [name, value] of Object.entries(process.env)) {
    if (value === undefined) continue
    if (SCRUBBED_ENV.includes(name)) continue
    env[name] = value
  }
  return { ...env, ...config.env }
}

/** Terminate a child and any grandchildren. */
export function killTree(child) {
  if (child === undefined || child === null) return
  try {
    child.kill('SIGKILL')
  } catch {
    // already gone
  }
  if (isWindows && typeof child.pid === 'number') {
    try {
      const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
      killer.on('error', () => {})
      killer.unref()
    } catch {
      // best effort
    }
  }
}

/** Read at most `cap` bytes from a file that may not exist. */
export async function readCapped(file, cap) {
  try {
    const stat = await fsp.stat(file)
    if (stat.size <= cap) return { text: await fsp.readFile(file, 'utf8'), truncated: false, bytes: stat.size }
    const handle = await fsp.open(file, 'r')
    try {
      const buffer = Buffer.alloc(cap)
      const { bytesRead } = await handle.read(buffer, 0, cap, 0)
      return { text: buffer.subarray(0, bytesRead).toString('utf8'), truncated: true, bytes: stat.size }
    } finally {
      await handle.close()
    }
  } catch {
    return { text: '', truncated: false, bytes: 0 }
  }
}

/**
 * Run a sculta launcher to completion.
 * @param {object} launcher
 * @param {string[]} extraArgs
 * @param {object} options
 * @param {string} options.cwd - working directory (the per-call temporary directory).
 * @param {string} options.stdoutPath
 * @param {string} options.stderrPath
 * @param {number} options.timeoutMs
 * @param {AbortSignal} [options.signal]
 * @param {object} options.env - full child environment.
 * @param {number} [options.maxBytes] - cap for each captured stream.
 */
export async function runProcess(launcher, extraArgs, { cwd, stdoutPath, stderrPath, timeoutMs, signal, env, maxBytes = 4 * 1024 * 1024 }) {
  if (signal?.aborted) throw abortError()
  let outFd
  let errFd
  try {
    outFd = fs.openSync(stdoutPath, 'w')
    errFd = fs.openSync(stderrPath, 'w')
  } catch (error) {
    if (outFd !== undefined) fs.closeSync(outFd)
    throw new ScultaError(`cannot create sculta output capture files in "${cwd}": ${error.message}`, {
      code: 'IO_ERROR',
      cause: error,
    })
  }

  let child
  try {
    child = spawn(launcher.command, [...launcher.args, ...extraArgs], {
      cwd,
      env,
      stdio: ['ignore', outFd, errFd],
      windowsHide: true,
      shell: false,
    })
  } catch (error) {
    fs.closeSync(outFd)
    fs.closeSync(errFd)
    throw new ScultaError(`cannot start ${launcher.label}: ${error.message}`, { code: 'SPAWN_FAILED', cause: error })
  }
  // The child holds duplicates; the parent copies can close immediately.
  fs.closeSync(outFd)
  fs.closeSync(errFd)

  let settled = false
  let timedOut = false
  let aborted = false
  let spawnError
  let exitCode = null
  let exitSignal = null

  const exit = new Promise((resolve) => {
    child.once('error', (error) => {
      spawnError = error
      if (!settled) {
        settled = true
        resolve()
      }
    })
    child.once('close', (code, signalName) => {
      exitCode = code
      exitSignal = signalName
      if (!settled) {
        settled = true
        resolve()
      }
    })
  })

  const timer = setTimeout(() => {
    timedOut = true
    killTree(child)
  }, timeoutMs)
  timer.unref?.()

  const onAbort = () => {
    aborted = true
    killTree(child)
  }
  signal?.addEventListener('abort', onAbort, { once: true })

  await exit
  clearTimeout(timer)
  signal?.removeEventListener('abort', onAbort)

  const stdout = await readCapped(stdoutPath, maxBytes)
  const stderr = await readCapped(stderrPath, maxBytes)

  if (aborted || signal?.aborted) throw abortError()
  if (timedOut) {
    throw new ScultaError(`sculta did not finish within ${timeoutMs} ms`, { code: 'TIMEOUT' })
  }
  if (spawnError !== undefined) {
    throw new ScultaError(
      `cannot run ${launcher.label}: ${spawnError.message}${spawnError.code === 'ENOENT' ? ' (executable not found)' : ''}`,
      { code: 'SPAWN_FAILED', cause: spawnError },
    )
  }

  return {
    exitCode: exitCode ?? (spawnError === undefined ? 1 : 1),
    signal: exitSignal,
    stdout: stdout.text,
    stderr: stderr.text,
    stdoutTruncated: stdout.truncated,
    stderrTruncated: stderr.truncated,
    launcher,
    args: extraArgs,
  }
}

/** An abort that the harness reports as ABORTED rather than a tool failure. */
export function abortError() {
  return Object.assign(new Error('sculta call aborted'), { name: 'AbortError' })
}

/** Build a model-facing failure message from a finished process. */
export function processFailure(verb, result) {
  return new ScultaError(
    formatFailure(verb, {
      exitCode: result.exitCode,
      stderr: result.stderr,
      stdout: result.stdout,
      runtime: result.launcher?.label,
    }),
    { code: 'SCULTA_FAILED', exitCode: result.exitCode },
  )
}
