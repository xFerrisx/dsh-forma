/**
 * Workspace containment for every file the plugin reads or writes.
 *
 * The plugin runs in the Harness Host process, which is not itself confined by
 * the sandbox that guards shell tools. These checks are therefore the boundary:
 * every input resolves inside the session workspace, every output resolves
 * inside the configured output directory, and symlinks are resolved before the
 * comparison so a link cannot redirect a write outside the allowed tree.
 */

import { randomUUID } from 'node:crypto'
import { promises as fsp } from 'node:fs'
import path from 'node:path'
import { PathError } from './errors.js'

const CASE_INSENSITIVE = process.platform === 'win32' || process.platform === 'darwin'

/** True when `candidate` is `root` or a descendant of it. */
export function isInside(root, candidate) {
  const relative = path.relative(root, candidate)
  if (relative === '') return true
  if (path.isAbsolute(relative)) return false
  return relative !== '..' && !relative.startsWith(`..${path.sep}`)
}

/** Case-fold a path for comparison on case-insensitive filesystems. */
function canonical(p) {
  return CASE_INSENSITIVE ? p.toLowerCase() : p
}

/**
 * Resolve `target` even when its tail does not exist yet: the deepest existing
 * ancestor is resolved, then the missing segments are appended.
 */
export async function realpathLoose(target) {
  let current = path.resolve(target)
  const tail = []
  for (;;) {
    try {
      const real = await fsp.realpath(current)
      return tail.length === 0 ? real : path.join(real, ...tail.reverse())
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
      const parent = path.dirname(current)
      if (parent === current) return path.join(current, ...tail.reverse())
      tail.push(path.basename(current))
      current = parent
    }
  }
}

/** Reject a path string that cannot be a safe single path. */
function assertPathString(value, label) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new PathError(`${label} must be a non-empty path string`)
  }
  if (value.includes('\u0000')) throw new PathError(`${label} must not contain NUL`)
}

/** The extension of a path, lowercased, without the dot. */
export function extensionOf(file) {
  return path.extname(file).replace(/^\./u, '').toLowerCase()
}

/**
 * One workspace view: the session root, the output directory, and the import
 * allowlist. Construct it per tool call because the session root is per agent.
 */
export class PathGuard {
  /**
   * @param {object} options
   * @param {string} options.workspaceRoot - absolute session workspace root.
   * @param {string} options.outputDir - absolute or workspace-relative output directory.
   * @param {string[]} [options.allowedInputDirs] - extra import directories.
   * @param {number} [options.maxOutputFileBytes] - publish cap for one file.
   */
  constructor({ workspaceRoot, outputDir, allowedInputDirs = [], maxOutputFileBytes = 268_435_456 }) {
    assertPathString(workspaceRoot, 'workspace root')
    this.declaredRoot = path.resolve(workspaceRoot)
    this.declaredOutput = outputDir
    this.declaredInputs = allowedInputDirs
    this.maxOutputFileBytes = maxOutputFileBytes
    this.ready = false
  }

  /** Resolve real roots, create the output directory, and build the import allowlist. */
  async init() {
    if (this.ready) return this
    const rootReal = await realpathLoose(this.declaredRoot)
    let rootStat
    try {
      rootStat = await fsp.stat(rootReal)
    } catch {
      throw new PathError(`workspace root "${this.declaredRoot}" does not exist`)
    }
    if (!rootStat.isDirectory()) throw new PathError(`workspace root "${this.declaredRoot}" is not a directory`)
    this.root = rootReal

    const output = path.resolve(this.root, this.declaredOutput)
    if (!isInside(this.root, output)) {
      throw new PathError(`output directory "${this.declaredOutput}" resolves outside the workspace "${this.root}"`)
    }
    const outputReal = await realpathLoose(output)
    if (!isInside(this.root, outputReal)) {
      throw new PathError(`output directory "${this.declaredOutput}" escapes the workspace through a symlink`)
    }
    await fsp.mkdir(outputReal, { recursive: true })
    this.output = outputReal

    const roots = [this.root]
    for (const [index, declared] of this.declaredInputs.entries()) {
      const resolved = path.resolve(this.root, declared)
      if (!isInside(this.root, resolved)) {
        throw new PathError(`allowedInputDirs[${index}] "${declared}" resolves outside the workspace`)
      }
      const real = await realpathLoose(resolved)
      if (!isInside(this.root, real)) {
        throw new PathError(`allowedInputDirs[${index}] "${declared}" escapes the workspace through a symlink`)
      }
      roots.push(real)
    }
    const byKey = new Map()
    for (const root of roots) byKey.set(canonical(root), root)
    this.inputRoots = [...byKey.values()]

    this.ready = true
    return this
  }

  /** The workspace-relative form of an absolute path, with forward slashes. */
  relative(absolutePath) {
    return path.relative(this.root, absolutePath).split(path.sep).join('/')
  }

  /**
   * Resolve an output path and require it to stay inside the output directory.
   * @param {string} requested - absolute or output-directory-relative path.
   * @param {object} [options]
   * @param {readonly string[]} [options.extensions] - allowed extensions without the dot.
   * @param {string} [options.label] - parameter name for messages.
   * @param {boolean} [options.createParent] - create parent directories.
   */
  async outputPath(requested, { extensions, label = 'path', createParent = true } = {}) {
    await this.init()
    assertPathString(requested, label)
    const absolute = path.resolve(this.output, requested)
    if (!isInside(this.output, absolute)) {
      throw new PathError(`${label} "${requested}" escapes the output directory "${this.declaredOutput}"; pass a path inside it`)
    }
    const extension = extensionOf(absolute)
    if (extensions !== undefined && !extensions.includes(extension)) {
      throw new PathError(`${label} "${requested}" must end in ${extensions.map(ext => `.${ext}`).join(', ')}`)
    }
    const resolved = await realpathLoose(absolute)
    if (!isInside(this.output, resolved)) {
      throw new PathError(`${label} "${requested}" escapes the output directory through a symlink`)
    }
    const stat = await fsp.lstat(absolute).catch(() => undefined)
    if (stat?.isSymbolicLink()) {
      throw new PathError(`${label} "${requested}" is a symbolic link; write to a regular file path instead`)
    }
    if (stat?.isDirectory()) throw new PathError(`${label} "${requested}" is a directory`)
    if (createParent) await fsp.mkdir(path.dirname(absolute), { recursive: true })
    return { absolute, relative: this.relative(absolute), extension }
  }

  /**
   * Resolve an input path that must exist as a regular file inside the workspace.
   * @param {string} requested - workspace-relative or absolute path.
   * @param {object} [options]
   * @param {readonly string[]} [options.extensions]
   * @param {string} [options.label]
   */
  async inputPath(requested, { extensions, label = 'input' } = {}) {
    await this.init()
    assertPathString(requested, label)
    const absolute = path.resolve(this.root, requested)
    if (!isInside(this.root, absolute)) {
      throw new PathError(`${label} "${requested}" is outside the workspace "${this.root}"`)
    }
    let real
    try {
      real = await fsp.realpath(absolute)
    } catch {
      throw new PathError(`${label} "${requested}" does not exist`)
    }
    if (!this.inputRoots.some(root => isInside(root, real))) {
      throw new PathError(`${label} "${requested}" resolves outside the allowed input directories`)
    }
    const stat = await fsp.stat(real)
    if (!stat.isFile()) throw new PathError(`${label} "${requested}" is not a regular file`)
    const extension = extensionOf(real)
    if (extensions !== undefined && !extensions.includes(extension)) {
      throw new PathError(`${label} "${requested}" must end in ${extensions.map(ext => `.${ext}`).join(', ')}`)
    }
    return { absolute: real, relative: this.relative(real), extension, bytes: stat.size }
  }

  /** Create an isolated per-call directory inside the output tree. */
  async createTempDir() {
    await this.init()
    return fsp.mkdtemp(path.join(this.output, '.sculta-tmp-'))
  }

  /** Remove a per-call directory, tolerating files a killed process still holds. */
  async removeTempDir(directory) {
    await fsp.rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
  }

  /**
   * Move a finished file from the temporary directory to its destination.
   * @returns {Promise<{absolute: string, relative: string, bytes: number}>}
   */
  async publish(tempFile, destination) {
    let stat
    try {
      stat = await fsp.stat(tempFile)
    } catch {
      throw new PathError(`sculta did not produce a file at "${destination.relative}"`)
    }
    if (!stat.isFile()) throw new PathError(`sculta did not produce a regular file at "${destination.relative}"`)
    if (stat.size === 0) throw new PathError(`sculta produced an empty file at "${destination.relative}"`)
    if (stat.size > this.maxOutputFileBytes) {
      throw new PathError(`${destination.relative} is ${stat.size} bytes, above the ${this.maxOutputFileBytes}-byte publish limit`)
    }
    await fsp.mkdir(path.dirname(destination.absolute), { recursive: true })
    try {
      await fsp.rename(tempFile, destination.absolute)
    } catch (error) {
      if (error?.code !== 'EXDEV' && error?.code !== 'EPERM' && error?.code !== 'EACCES') throw error
      await fsp.copyFile(tempFile, destination.absolute)
      await fsp.rm(tempFile, { force: true })
    }
    return { absolute: destination.absolute, relative: destination.relative, bytes: stat.size }
  }

  /** A collision-free name for a copied import inside the temp directory. */
  importName(index = 0) {
    return index === 0 ? `input${randomUUID().slice(0, 8)}` : `input-${index}`
  }
}

/**
 * Create a guard for a tool call.
 * @param {object} options
 * @param {string} options.workspaceRoot
 * @param {string} options.outputDir
 * @param {string[]} [options.allowedInputDirs]
 * @param {number} [options.maxOutputFileBytes]
 */
export async function createGuard(options) {
  return new PathGuard(options).init()
}
