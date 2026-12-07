/**
 * Session-scoped live preview feed.
 *
 * After each successful modeling step the manager writes a bounded state file
 * and, at most once per throttle window, a rendered PNG into a hidden
 * `.sculta-live/<session>/` directory inside the workspace. The DSH Client panel
 * reads those two files through the workspace-files Remote, so no custom RPC or
 * WebSocket is needed.
 *
 * Failures never overwrite the last valid image: the state records the error and
 * keeps `imageRevision` pointing at the last successful render. A render that is
 * superseded by a newer step is discarded, and the newer one is scheduled.
 */

import { promises as fsp } from 'node:fs'
import path from 'node:path'
import { truncate } from './errors.js'

/** Hidden directory, relative to the session workspace root. */
export const LIVE_DIRECTORY = '.sculta-live'

/** Sanitize a Session id into one path segment both Host and Client compute identically. */
export function liveSessionKey(sessionId) {
  const key = String(sessionId ?? '').replace(/[^A-Za-z0-9_-]/gu, '_').slice(0, 96)
  return key === '' ? 'session' : key
}

/** Workspace-relative path of the state document for one Session. */
export function liveStatePath(sessionId) {
  return `${LIVE_DIRECTORY}/${liveSessionKey(sessionId)}/state.json`
}

/** Workspace-relative path of the latest preview image for one Session. */
export function liveImagePath(sessionId) {
  return `${LIVE_DIRECTORY}/${liveSessionKey(sessionId)}/preview.png`
}

/** Round a display number. */
function round(value, digits = 3) {
  if (!Number.isFinite(value)) return 0
  const rounded = Number(value.toFixed(digits))
  // JSON cannot preserve -0; keep the live state lossless-JSON safe.
  return rounded === 0 ? 0 : rounded
}

/** Compact part facts for the panel. */
function summarizeParts(parts, maxParts) {
  if (!Array.isArray(parts)) return []
  return parts.slice(0, maxParts).map(part => ({
    name: String(part?.name ?? 'part'),
    verts: Number(part?.verts ?? 0),
    faces: Number(part?.faces ?? 0),
    tris: Number(part?.tris ?? 0),
    watertight: part?.watertight === true,
    nonManifoldEdges: Number(part?.nonManifoldEdges ?? 0),
    genus: Number(part?.genus ?? 0),
    bboxMin: Array.isArray(part?.bboxMin) ? part.bboxMin.map(value => round(Number(value))) : [],
    bboxMax: Array.isArray(part?.bboxMax) ? part.bboxMax.map(value => round(Number(value))) : [],
    size: Array.isArray(part?.size) ? part.size.map(value => round(Number(value))) : [],
  }))
}

/** Overall bounds across parts that report a bounding box. */
function boundsOf(parts) {
  const min = [Infinity, Infinity, Infinity]
  const max = [-Infinity, -Infinity, -Infinity]
  let found = false
  for (const part of parts) {
    if (!Array.isArray(part.bboxMin) || !Array.isArray(part.bboxMax) || part.bboxMin.length !== 3 || part.bboxMax.length !== 3) continue
    for (let axis = 0; axis < 3; axis += 1) {
      const low = Number(part.bboxMin[axis])
      const high = Number(part.bboxMax[axis])
      if (!Number.isFinite(low) || !Number.isFinite(high)) continue
      min[axis] = Math.min(min[axis], low)
      max[axis] = Math.max(max[axis], high)
      found = true
    }
  }
  if (!found) return null
  return {
    min: min.map(value => round(value)),
    max: max.map(value => round(value)),
    size: max.map((value, axis) => round(value - min[axis])),
  }
}

/** A concise step label for the panel. */
export function stepLabel(tool, source, outputPath) {
  if (tool === 'sculta_mesh') return `Mesh - ${String(outputPath ?? 'imported model')}`
  if (tool === 'sculta_export') return `Export - ${String(outputPath ?? 'model')}`
  const script = typeof source?.script === 'string' ? source.script : ''
  const lines = script.split(/\r?\n/u).map(line => line.trim()).filter(line => line !== '')
  const first = lines.find(line => line.includes('=') && !line.startsWith('units(')) ?? lines[0] ?? ''
  const label = first.length > 64 ? `${first.slice(0, 64)}...` : first
  return label === '' ? 'Sculta-Pipe step' : `Eval - ${label}`
}

export class LivePreviewManager {
  /**
   * @param {object} options
   * @param {import('./config.js').normalizeConfig extends (raw: unknown) => infer C ? C : never} options.config
   * @param {import('./sculta.js').ScultaService} options.service
   */
  constructor({ config, service }) {
    this.config = config
    this.service = service
    this.sessions = new Map()
    this.disposed = false
  }

  /** Whether the feed is enabled by configuration. */
  get enabled() {
    return this.config.livePreview === true
  }

  /**
   * Record a successful modeling step and schedule its preview render.
   * Best effort: a preview problem must never fail the modeling call.
   */
  async update(options) {
    try {
      await this.#update(options)
    } catch {
      // The live feed is optional; the tool result remains authoritative.
    }
  }

  /** @private */
  async #update({ exec, tool, source, value, unit, outputPath }) {
    if (!this.enabled || this.disposed) return
    const record = await this.#record(exec)
    if (record === undefined) return
    const parts = summarizeParts(value?.parts ?? record.state.parts, this.config.maxParts)
    const revision = record.state.revision + 1
    record.attempt = revision
    record.source = source
    record.unit = unit
    record.state = {
      ...record.state,
      revision,
      status: 'pending',
      tool,
      label: stepLabel(tool, source, outputPath),
      unit,
      updatedAt: Date.now(),
      parts,
      partCount: parts.length,
      bounds: boundsOf(parts),
      error: null,
    }
    await this.#writeState(record)
    this.#schedule(record)
  }

  /**
   * Record a failed step without discarding the last valid image.
   * Best effort for the same reason as `update`.
   */
  async fail(options) {
    try {
      await this.#fail(options)
    } catch {
      // The modeling error itself is reported by the tool.
    }
  }

  /** @private */
  async #fail({ exec, tool, error }) {
    if (!this.enabled || this.disposed) return
    const record = await this.#record(exec)
    if (record === undefined) return
    clearTimeout(record.timer)
    record.timer = undefined
    record.attempt += 1
    const message = error instanceof Error ? error.message : String(error ?? 'unknown error')
    record.state = {
      ...record.state,
      revision: record.state.revision + 1,
      status: 'error',
      tool,
      updatedAt: Date.now(),
      error: {
        message: truncate(message, 2_000),
        tool,
        at: Date.now(),
        rolledBack: true,
      },
    }
    await this.#writeState(record)
  }

  /** Remove one Session's feed when its Agent is disposed. */
  async cleanup(sessionId) {
    const key = liveSessionKey(sessionId)
    const record = this.sessions.get(key)
    if (record === undefined) return
    record.disposed = true
    clearTimeout(record.timer)
    this.sessions.delete(key)
    if (record.directory !== undefined) {
      await fsp.rm(record.directory, { recursive: true, force: true }).catch(() => {})
    }
  }

  /** Remove every feed this plugin owns. */
  async dispose() {
    if (this.disposed) return
    this.disposed = true
    const records = [...this.sessions.values()]
    this.sessions.clear()
    for (const record of records) {
      record.disposed = true
      clearTimeout(record.timer)
    }
    await Promise.all(records.map(record => record.directory === undefined
      ? undefined
      : fsp.rm(record.directory, { recursive: true, force: true }).catch(() => {})))
  }

  /** Resolve or create the per-Session record and its hidden directory. */
  async #record(exec) {
    const agent = exec?.agent
    const sessionId = agent?.session?.id
    if (sessionId === undefined) return undefined
    const key = liveSessionKey(sessionId)
    let record = this.sessions.get(key)
    if (record !== undefined) return record
    const root = await this.service.workspaceRoot(exec)
    const directory = path.join(root, LIVE_DIRECTORY, key)
    // One-time migration from the pre-Sculta hidden feed for this session.
    await fsp.rm(path.join(root, '.forma-live', key), { recursive: true, force: true }).catch(() => {})
    record = {
      key,
      sessionId,
      agent,
      directory,
      state: {
        version: 1,
        sessionId: String(sessionId),
        revision: 0,
        status: 'idle',
        tool: null,
        label: '',
        unit: this.config.defaultUnit,
        updatedAt: 0,
        parts: [],
        partCount: 0,
        bounds: null,
        image: 'preview.png',
        imageRevision: 0,
        error: null,
        lastValid: null,
        debounceMs: this.config.livePreviewDebounceMs,
        minIntervalMs: this.config.livePreviewMinIntervalMs,
      },
      source: undefined,
      unit: this.config.defaultUnit,
      timer: undefined,
      running: false,
      dirty: false,
      attempt: 0,
      lastRenderAt: 0,
      disposed: false,
    }
    this.sessions.set(key, record)
    return record
  }

  /** Debounce the next render and enforce the minimum interval. */
  #schedule(record) {
    if (record.disposed || record.source === undefined) return
    if (record.running) {
      record.dirty = true
      return
    }
    // A pending timer already covers every later step: keeping the earliest one
    // guarantees a preview during a long batch instead of starving until it ends.
    if (record.timer !== undefined) return
    const now = Date.now()
    const delay = Math.max(
      this.config.livePreviewDebounceMs,
      record.lastRenderAt + this.config.livePreviewMinIntervalMs - now,
    )
    record.timer = setTimeout(() => {
      record.timer = undefined
      void this.#render(record)
    }, Math.max(0, delay))
    record.timer.unref?.()
  }

  /** Render the newest source and publish the image and state atomically enough for polling. */
  async #render(record) {
    if (record.disposed || this.disposed || record.running) return
    if (record.source === undefined) return
    const attempt = record.attempt
    const source = record.source
    const unit = record.unit
    record.running = true
    const startedAt = Date.now()
    try {
      const view = this.config.livePreviewView
      const size = Math.max(128, Math.min(this.config.livePreviewSize, this.config.maxRenderSize))
      const preview = await this.service.capturePreview({
        exec: { agent: record.agent },
        ...source,
        unit,
        view,
        size,
      })
      if (record.disposed || this.disposed || attempt !== record.attempt) return
      if (!Buffer.isBuffer(preview.png) || preview.png.length === 0) {
        throw new Error('the preview render produced no image')
      }
      await fsp.mkdir(record.directory, { recursive: true })
      await this.#writeAtomic(path.join(record.directory, 'preview.png'), preview.png)
      const parts = summarizeParts(preview.summary?.parts ?? record.state.parts, this.config.maxParts)
      record.state = {
        ...record.state,
        status: 'ok',
        updatedAt: Date.now(),
        durationMs: Date.now() - startedAt,
        parts,
        partCount: parts.length,
        bounds: boundsOf(parts),
        imageRevision: attempt,
        error: null,
        lastValid: { revision: attempt, at: Date.now(), tool: record.state.tool },
        previewTransport: preview.transport,
        previewRuntime: preview.runtime,
      }
      await this.#writeState(record)
    } catch (error) {
      if (!record.disposed && !this.disposed && attempt === record.attempt) {
        const message = error instanceof Error ? error.message : String(error)
        record.state = {
          ...record.state,
          status: 'preview-error',
          updatedAt: Date.now(),
          error: {
            message: truncate(`Preview render failed: ${message}`, 2_000),
            tool: 'live-preview',
            at: Date.now(),
            rolledBack: false,
          },
        }
        await this.#writeState(record).catch(() => {})
      }
    } finally {
      record.running = false
      record.lastRenderAt = Date.now()
      if (!record.disposed && !this.disposed && (record.dirty || attempt !== record.attempt)) {
        record.dirty = false
        this.#schedule(record)
      }
    }
  }

  /** Write the state document after any image it references. */
  async #writeState(record) {
    await fsp.mkdir(record.directory, { recursive: true })
    await this.#writeAtomic(
      path.join(record.directory, 'state.json'),
      Buffer.from(`${JSON.stringify(record.state, null, 2)}\n`, 'utf8'),
    )
  }

  /** Replace a file through a same-directory temporary file. */
  async #writeAtomic(file, data) {
    const temporary = `${file}.${process.pid}.tmp`
    await fsp.writeFile(temporary, data)
    try {
      await fsp.rename(temporary, file)
    } catch (error) {
      // Windows can refuse the replace while another process has the target open.
      if (error?.code !== 'EPERM' && error?.code !== 'EACCES' && error?.code !== 'EEXIST') throw error
      await fsp.rm(file, { force: true })
      await fsp.rename(temporary, file)
    }
  }
}
