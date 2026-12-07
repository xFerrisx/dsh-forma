/**
 * Sculta operations: evaluate Sculta-Pipe, inspect geometry, convert and export
 * models, run mesh operations, and render previews.
 *
 * Every operation runs in one isolated temporary directory inside the output
 * tree, with a validated destination for each file. The CLI transport writes
 * its script to that directory and captures stdout/stderr to files; the MCP
 * transport starts a fresh `sculta-mcp` process there so a call never depends on
 * state left behind by an earlier call.
 */

import { promises as fsp } from 'node:fs'
import path from 'node:path'
import { ScultaError, failureHint, formatFailure, truncate } from './errors.js'
import { createGuard, extensionOf } from './paths.js'
import { buildImportScript, evalArgs, meshFormat, meshOperations, specArgs } from './scripts.js'
import { childEnvironment, resolveCliLauncher, resolveMcpLauncher, runProcess } from './process.js'
import { McpClient } from './mcp.js'

const MESH_EXTENSIONS = Object.freeze(['glb', 'obj', 'stl', '3mf', 'step', 'stp', 'blend'])

/** Mesh formats accepted by `sculta_export`, `sculta_mesh`, and `sculta_eval`. */
export const MESH_FORMATS = Object.freeze(['glb', 'obj', 'stl', '3mf', 'step', 'blend'])

/** One compact part line from sculta's text observation, used by the MCP transport. */
const PART_LINE = /^-\s+([^:]+):\s+V=(\d+)\s+F=(\d+)\s+WT=(\w+)\s+NM=(\d+)\s+B=(\d+)\s+g=(-?\d+)\s+vol=([-+0-9.eE]+)\s+bbox=\[([^\]]+)\]\.\.\[([^\]]+)\]\s+size=\[([^\]]+)\]/u

/** Round a numeric field for a compact, stable result. */
function round(value, digits = 6) {
  if (!Number.isFinite(value)) return 0
  const rounded = Number(value.toFixed(digits))
  // JSON cannot preserve -0; normalize it so the tool value stays lossless JSON.
  return rounded === 0 ? 0 : rounded
}

/** Parse a bracketed number list such as `[-1.00,0,2]`. */
function numbers(text) {
  return String(text)
    .split(',')
    .map(entry => Number(entry.trim()))
    .filter(entry => Number.isFinite(entry))
}

/**
 * Parse sculta's compact text observation (the MCP transport returns text, not JSON).
 * @param {string} text
 */
export function parseCompactObservation(text) {
  const value = {
    ok: true,
    elapsedMs: 0,
    unit: undefined,
    partsTotal: 0,
    parts: [],
    diff: '',
    warnings: [],
  }
  let lastPart
  for (const raw of String(text ?? '').split(/\r?\n/u)) {
    const line = raw.trimEnd()
    const header = /^OK\s+\[([\d.]+)ms\]\s+parts=(\d+)(?:\s+unit=(\w+))?/u.exec(line.trim())
    if (header !== null) {
      value.elapsedMs = Number(header[1])
      value.partsTotal = Number(header[2])
      if (header[3] !== undefined) value.unit = header[3]
      continue
    }
    const part = PART_LINE.exec(line)
    if (part !== null) {
      lastPart = {
        name: part[1].trim(),
        verts: Number(part[2]),
        faces: Number(part[3]),
        watertight: part[4] === 'ok' || part[4] === 'true',
        nonManifoldEdges: Number(part[5]),
        boundaryEdges: Number(part[6]),
        genus: Number(part[7]),
        volume: round(Number(part[8])),
        bboxMin: numbers(part[9]),
        bboxMax: numbers(part[10]),
        size: numbers(part[11]),
      }
      value.parts.push(lastPart)
      continue
    }
    const tags = /^\s+tags:\s*(.+)$/u.exec(line)
    if (tags !== null && lastPart !== undefined) {
      lastPart.tags = {}
      for (const match of tags[1].matchAll(/([A-Za-z0-9_]+)\((\d+)\)/gu)) {
        lastPart.tags[match[1]] = Number(match[2])
      }
      continue
    }
    const diff = /^diff:\s*(.*)$/u.exec(line)
    if (diff !== null) {
      value.diff = diff[1].trim()
      continue
    }
    if (/^(?:WARN|warning):/iu.test(line.trim())) value.warnings.push(line.trim())
  }
  if (value.partsTotal === 0) value.partsTotal = value.parts.length
  return value
}

/** Parse a lint text block into the structured shape the tools return. */
export function parseLintText(text) {
  const source = String(text ?? '')
  const findings = []
  const contacts = []
  let clean = false
  for (const raw of source.split(/\r?\n/u)) {
    const line = raw.trim()
    if (/lint:\s*0 findings/iu.test(line)) clean = true
    const finding = /^-\s+\[(\w+)\|([A-Z0-9_]+)\]\s+([^:]+):\s+(.*)$/u.exec(line)
    if (finding !== null) {
      findings.push({
        severity: finding[1].toLowerCase(),
        code: finding[2],
        part: finding[3].trim(),
        message: finding[4].trim(),
      })
    }
    const contact = /^contacts:\s*(.*)$/u.exec(line)
    if (contact !== null) {
      for (const match of contact[1].matchAll(/([^\s,]+?)<->([^\s,=]+)=([A-Z_]+)/gu)) {
        contacts.push({ a: match[1], b: match[2], kind: match[3] })
      }
    }
  }
  if (clean) return { clean: true, text: truncate(source, 4_096), findings: [], contacts }
  return { clean: findings.length === 0, text: truncate(source, 4_096), findings, contacts }
}

/** Parse the single JSON observation `sculta eval --json` prints. */
export function parseObservation(stdout) {
  const text = String(stdout ?? '')
  const candidates = [text.trim()]
  for (const line of text.split(/\r?\n/u)) {
    if (line.trim().startsWith('{')) candidates.push(line.trim())
  }
  for (const candidate of candidates) {
    if (candidate === '') continue
    try {
      const parsed = JSON.parse(candidate)
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed
    } catch {
      // try the next candidate
    }
  }
  return undefined
}

/** Normalize sculta's JSON observation into the tool-facing summary. */
export function summarizeObservation(observation, { maxParts }) {
  const entries = Object.entries(observation?.parts ?? {})
  const parts = entries.slice(0, maxParts).map(([name, part]) => ({
    name,
    verts: Number(part?.verts ?? 0),
    faces: Number(part?.faces ?? 0),
    tris: Number(part?.tris ?? 0),
    watertight: part?.watertight === true,
    nonManifoldEdges: Number(part?.non_manifold_edges ?? 0),
    boundaryEdges: Number(part?.boundary_edges ?? 0),
    euler: Number(part?.euler ?? 0),
    genus: Number(part?.genus ?? 0),
    volume: round(Number(part?.volume ?? 0)),
    surfaceArea: round(Number(part?.surface_area ?? 0)),
    bboxMin: (part?.bbox_min ?? []).map(entry => round(Number(entry))),
    bboxMax: (part?.bbox_max ?? []).map(entry => round(Number(entry))),
    size: (part?.size ?? []).map(entry => round(Number(entry))),
    ...part?.tags === undefined || part.tags === null || typeof part.tags !== 'object'
      ? {}
      : { tags: Object.fromEntries(Object.entries(part.tags).slice(0, 48).map(([key, count]) => [key, Number(count)])) },
  }))
  const text = String(observation?.text ?? '')
  const unitFromText = /(?:^|\s)unit=([a-z]+)/u.exec(text)
  return {
    parts,
    partsTotal: entries.length,
    text,
    diff: String(observation?.diff ?? ''),
    warnings: Array.isArray(observation?.warnings) ? observation.warnings.map(String) : [],
    elapsedMs: Number(observation?.elapsed_ms ?? 0),
    unit: typeof observation?.unit === 'string'
      ? observation.unit
      : unitFromText === null ? undefined : unitFromText[1],
    lint: observation?.lint === undefined ? undefined : {
      clean: observation.lint.clean === true,
      text: String(observation.lint.text ?? ''),
      findings: Array.isArray(observation.lint.findings)
        ? observation.lint.findings.slice(0, 32).map(finding => ({
          code: String(finding?.code ?? ''),
          severity: String(finding?.severity ?? ''),
          part: String(finding?.part ?? ''),
          message: String(finding?.message ?? ''),
        }))
        : [],
      contacts: Array.isArray(observation.lint.contacts)
        ? observation.lint.contacts.slice(0, 32).map(contact => ({
          a: String(contact?.a ?? ''),
          b: String(contact?.b ?? ''),
          kind: String(contact?.kind ?? ''),
        }))
        : [],
    },
  }
}

/** PNG dimensions from the IHDR chunk. */
export function pngSize(buffer) {
  if (buffer.length < 24 || buffer.readUInt32BE(0) !== 0x89504e47) return undefined
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) }
}

/** The temporary file name for one output kind. */
function tempNameFor(kind, format) {
  if (kind === 'mesh') return `out.${format === 'step' ? 'step' : format}`
  if (kind === 'png') return 'preview.png'
  return 'drawing.svg'
}

export class ScultaService {
  /**
   * @param {object} ctx - plugin context with `get` and tool services.
   * @param {ReturnType<import('./config.js').normalizeConfig>} config
   */
  constructor(ctx, config) {
    this.ctx = ctx
    this.config = config
    this.guards = new Map()
    this.specCache = new Map()
  }

  /** The workspace root for a call: explicit config, the agent's working directory, or the process cwd. */
  async workspaceRoot(exec) {
    if (this.config.workspaceRoot !== '') return path.resolve(this.config.workspaceRoot)
    const workingDirectory = this.ctx.get?.('workingDirectory')
    if (exec?.agent !== undefined && typeof workingDirectory?.ensure === 'function') {
      const directory = await workingDirectory.ensure(exec.agent, exec.signal)
      if (typeof directory === 'string' && directory !== '') return path.resolve(directory)
    }
    return process.cwd()
  }

  /** Reuse one initialized guard per workspace root. */
  async guardFor(root) {
    let pending = this.guards.get(root)
    if (pending === undefined) {
      pending = createGuard({
        workspaceRoot: root,
        outputDir: this.config.outputDir,
        allowedInputDirs: this.config.allowedInputDirs,
        maxOutputFileBytes: this.config.maxOutputFileBytes,
      })
      this.guards.set(root, pending)
    }
    return pending
  }

  /** Run `fn` with an initialized guard and a temporary directory that is removed afterwards. */
  async withTemp(exec, fn) {
    const root = await this.workspaceRoot(exec)
    const guard = await this.guardFor(root)
    const temp = await guard.createTempDir()
    try {
      return await fn({ root, guard, temp })
    } finally {
      if (!this.config.keepTemp) {
        await guard.removeTempDir(temp).catch(() => {})
      }
    }
  }

  /** Resolve the launcher for the configured transport. */
  launcherFor(transport, root) {
    if (transport === 'mcp') {
      const cli = this.config.mcpCommand === '' ? resolveCliLauncher(this.config, root) : undefined
      return resolveMcpLauncher(this.config, root, cli)
    }
    return resolveCliLauncher(this.config, root)
  }

  /**
   * Run one scene and publish its requested outputs.
   * @param {object} options
   * @param {object} options.exec
   * @param {string} options.script
   * @param {string} options.unit
   * @param {boolean} options.strict
   * @param {boolean} options.scene
   * @param {boolean} [options.critique]
   * @param {number} [options.size]
   * @param {string} [options.view]
   * @param {Array<{kind: 'mesh'|'png'|'svg', path: string, format?: string, label?: string}>} [options.outputs]
   * @param {boolean} [options.renderTimeout]
   * @param {boolean} [options.capturePreview] - render one PNG into the temporary directory and return its bytes.
   */
  async runScene({ exec, script, prepare, unit, strict, scene, critique, size, view, outputs = [], renderTimeout = false, capturePreview = false }) {
    const transport = this.config.transport
    return await this.withTemp(exec, async ({ root, guard, temp }) => {
      const resolvedScript = prepare === undefined ? script : await prepare({ temp, guard })
      if (typeof resolvedScript !== 'string' || resolvedScript.trim() === '') {
        throw new ScultaError('the model source is empty: pass a Sculta-Pipe script or a model to import', {
          code: 'INVALID_ARGUMENT',
        })
      }
      const bytes = Buffer.byteLength(resolvedScript, 'utf8')
      if (bytes > this.config.maxScriptBytes) {
        throw new ScultaError(
          `script is ${bytes} bytes, above the ${this.config.maxScriptBytes}-byte limit; split the model into stages`,
          { code: 'SCRIPT_TOO_LARGE' },
        )
      }
      // Validate every destination before sculta starts so a rejected path cannot leave partial output.
      const prepared = []
      for (const output of outputs) {
        const extensions = output.kind === 'mesh'
          ? [output.format ?? extensionOf(output.path), ...(output.format === 'step' || extensionOf(output.path) === 'stp' ? ['step', 'stp'] : [])]
          : [output.kind]
        const destination = await guard.outputPath(output.path, { extensions, label: output.label ?? output.kind })
        prepared.push({ ...output, destination, tempName: tempNameFor(output.kind, output.format ?? destination.extension) })
      }
      if (capturePreview && !prepared.some(item => item.kind === 'png')) {
        prepared.push({ kind: 'png', tempName: 'preview.png', capture: true })
      }
      const timeoutMs = renderTimeout ? this.config.renderTimeoutMs : this.config.timeoutMs
      const launcher = this.launcherFor(transport, root)
      const result = transport === 'mcp'
        ? await this.runMcpScene({ launcher, temp, script: resolvedScript, unit, strict, scene, critique, size, view, prepared, timeoutMs, signal: exec?.signal })
        : await this.runCliScene({ launcher, temp, script: resolvedScript, unit, strict, scene, critique, size, view, prepared, timeoutMs, signal: exec?.signal })

      const files = []
      for (const item of prepared) {
        if (item.capture === true) continue
        const tempFile = path.join(temp, item.tempName)
        const published = await guard.publish(tempFile, item.destination)
        files.push({
          path: published.relative,
          bytes: published.bytes,
          format: item.kind === 'mesh' ? (item.format ?? published.relative.split('.').pop()) : item.kind,
          absolute: published.absolute,
        })
      }
      let previewPng
      if (capturePreview) {
        try {
          previewPng = await fsp.readFile(path.join(temp, 'preview.png'))
        } catch {
          throw new ScultaError('sculta reported success but produced no preview image', { code: 'OUTPUT_MISSING' })
        }
        if (previewPng.length === 0) throw new ScultaError('sculta produced an empty preview image', { code: 'OUTPUT_MISSING' })
      }
      return { ...result, files, unit, transport, runtime: launcher.label, previewPng }
    })
  }

  /**
   * Render the current scene to PNG bytes without publishing a workspace file.
   * Used by the live-preview feed, which owns its own hidden directory.
   */
  async capturePreview({ exec, script, prepare, unit, view, size }) {
    const result = await this.runScene({
      exec,
      script,
      prepare,
      unit,
      strict: false,
      scene: true,
      ...(view === undefined ? {} : { view }),
      ...(size === undefined ? {} : { size }),
      capturePreview: true,
      renderTimeout: true,
    })
    return { png: result.previewPng, summary: result.summary, runtime: result.runtime, transport: result.transport }
  }

  /** CLI branch of a scene run. */
  async runCliScene({ launcher, temp, script, unit, strict, scene, critique, size, view, prepared, timeoutMs, signal }) {
    const scriptPath = path.join(temp, 'script.sculta')
    await fsp.writeFile(scriptPath, script, 'utf8')
    const mesh = prepared.find(item => item.kind === 'mesh')
    const png = prepared.find(item => item.kind === 'png')
    const svg = prepared.find(item => item.kind === 'svg')
    const args = evalArgs({
      strict,
      unit,
      scene,
      critique,
      file: 'script.sculta',
      ...(mesh === undefined ? {} : { out: mesh.tempName }),
      ...(png === undefined ? {} : { render: png.tempName }),
      ...(svg === undefined ? {} : { draw: svg.tempName }),
      ...(png === undefined || size === undefined ? {} : { size }),
      ...(png === undefined || view === undefined ? {} : { view }),
    })
    const result = await runProcess(launcher, args, {
      cwd: temp,
      stdoutPath: path.join(temp, 'stdout.log'),
      stderrPath: path.join(temp, 'stderr.log'),
      timeoutMs,
      signal,
      env: childEnvironment(this.config),
      maxBytes: Math.max(this.config.maxOutputBytes * 4, 1024 * 1024),
    })
    const observation = parseObservation(result.stdout)
    if (observation === undefined) {
      throw new ScultaError(
        `sculta ${describeAction(script)} failed without a JSON observation (exit ${result.exitCode})` +
          `${result.stderr.trim() === '' ? '' : `: ${truncate(result.stderr.trim(), 800)}`}`,
        { code: 'SCULTA_FAILED', exitCode: result.exitCode },
      )
    }
    if (observation.ok === false) {
      throw new ScultaError(
        formatFailure('eval', {
          error: typeof observation.error === 'string' ? observation.error : undefined,
          exitCode: [1, 2, 3].includes(result.exitCode) ? result.exitCode : undefined,
          runtime: launcher.label,
        }),
        { code: 'SCULTA_FAILED', exitCode: result.exitCode },
      )
    }
    const summary = summarizeObservation(observation, { maxParts: this.config.maxParts })
    if (critique && observation.lint === undefined && result.stderr.trim() !== '') {
      summary.warnings.push(truncate(result.stderr.trim(), 1_024))
    }
    return { summary, text: truncate(String(observation.text ?? ''), this.config.maxOutputBytes), images: [] }
  }

  /** Call one MCP tool, adding the actionable suffix the CLI path also reports. */
  async mcpCall(client, name, args, options) {
    try {
      return await client.callTool(name, args, options)
    } catch (error) {
      if (error instanceof ScultaError && error.code === 'SCULTA_FAILED') {
        const hint = failureHint(error.message)
        if (hint !== '') {
          throw new ScultaError(`${error.message}.${hint}`, { code: 'SCULTA_FAILED', cause: error })
        }
      }
      throw error
    }
  }

  /** MCP branch of a scene run: one fresh server, eval (+ inspect when lint is requested). */
  async runMcpScene({ launcher, temp, script, unit, strict, scene, critique, size, view, prepared, timeoutMs, signal }) {
    const client = new McpClient({
      launcher,
      cwd: temp,
      env: childEnvironment(this.config),
      timeoutMs,
    })
    try {
      await client.start()
      const out = prepared.map(item => item.tempName)
      // MCP eval has no unit argument; declare it in the script like the CLI `--unit` flag.
      const code = unit === undefined ? script : `units("${unit}")\n${script}`
      const evaluation = await this.mcpCall(client, 'eval', {
        code,
        strict,
        ...(scene ? { scene: true } : {}),
        ...(out.length > 0 ? { out } : {}),
        ...(size === undefined || prepared.every(item => item.kind !== 'png') ? {} : { size }),
        ...(view === undefined || prepared.every(item => item.kind !== 'png') ? {} : { view }),
      }, { timeoutMs, signal })
      const parsed = parseCompactObservation(evaluation.text)
      const summary = {
        ...parsed,
        parts: parsed.parts.map(part => ({
          ...part,
          euler: 0,
          surfaceArea: 0,
          bboxMin: part.bboxMin ?? [],
          bboxMax: part.bboxMax ?? [],
          size: part.size ?? [],
        })),
        text: truncate(evaluation.text, this.config.maxOutputBytes),
      }
      // MCP inspect adds lint; eval alone already reports scene invariants.
      const inspectArgs = {
        ...(critique ? { lint: true } : {}),
      }
      if (critique) {
        const inspected = await this.mcpCall(client, 'inspect', inspectArgs, { timeoutMs, signal })
        summary.lint = parseLintText(inspected.text)
        summary.text = truncate(`${evaluation.text}\n${inspected.text}`, this.config.maxOutputBytes)
      }
      return {
        summary,
        text: summary.text,
        images: evaluation.images.map(image => ({ data: image.data, mimeType: image.mimeType })),
      }
    } finally {
      client.dispose()
    }
  }

  /** `sculta_eval`: evaluate a script and optionally write outputs in the same call. */
  async eval({ exec, script, prepare, unit, strict, scene, exportPath, renderPath, drawPath, view, size, lint }) {
    const outputs = []
    if (exportPath !== undefined) {
      const format = meshFormat(undefined, exportPath)
      outputs.push({ kind: 'mesh', path: exportPath, format, label: 'export' })
    }
    if (renderPath !== undefined) outputs.push({ kind: 'png', path: renderPath, label: 'render' })
    if (drawPath !== undefined) outputs.push({ kind: 'svg', path: drawPath, label: 'draw' })
    const result = await this.runScene({
      exec,
      script,
      prepare,
      unit,
      strict,
      scene,
      critique: lint === true,
      size,
      view: renderPath === undefined ? undefined : view,
      outputs,
      renderTimeout: renderPath !== undefined || drawPath !== undefined,
    })
    return {
      value: {
        ok: true,
        transport: result.transport,
        runtime: result.runtime,
        unit: result.summary.unit ?? unit,
        elapsedMs: result.summary.elapsedMs,
        parts: result.summary.parts,
        partsTotal: result.summary.partsTotal,
        text: result.summary.text,
        diff: result.summary.diff,
        warnings: result.summary.warnings,
        ...(result.summary.lint === undefined ? {} : { lint: result.summary.lint }),
        files: publicFiles(result.files),
        scriptBytes: Buffer.byteLength(script, 'utf8'),
      },
      imagePath: result.files.find(file => file.format === 'png')?.absolute,
    }
  }

  /** `sculta_inspect`: evaluate without exporting and return invariants and lint. */
  async inspect({ exec, script, prepare, unit, strict, scene, lint }) {
    const result = await this.runScene({
      exec,
      script,
      prepare,
      unit,
      strict,
      scene,
      critique: lint === true,
    })
    return {
      value: {
        ok: true,
        transport: result.transport,
        runtime: result.runtime,
        unit: result.summary.unit ?? unit,
        elapsedMs: result.summary.elapsedMs,
        parts: result.summary.parts,
        partsTotal: result.summary.partsTotal,
        text: result.summary.text,
        diff: result.summary.diff,
        warnings: result.summary.warnings,
        ...(result.summary.lint === undefined ? {} : { lint: result.summary.lint }),
        files: [],
      },
    }
  }

  /** `sculta_export` and `sculta_mesh`: write one model file. */
  async writeModel({ exec, script, prepare, unit, strict, scene, outputPath, format, source }) {
    const result = await this.runScene({
      exec,
      script,
      prepare,
      unit,
      strict,
      scene,
      outputs: [{ kind: 'mesh', path: outputPath, format, label: 'output' }],
    })
    const file = result.files[0]
    return {
      value: {
        ok: true,
        transport: result.transport,
        runtime: result.runtime,
        unit: result.summary.unit ?? unit,
        source,
        elapsedMs: result.summary.elapsedMs,
        format,
        path: file.path,
        bytes: file.bytes,
        parts: result.summary.parts,
        partsTotal: result.summary.partsTotal,
        text: result.summary.text,
        warnings: result.summary.warnings,
        files: publicFiles(result.files),
      },
    }
  }

  /** `sculta_render`: write one PNG or SVG preview, returning PNG bytes for an image block. */
  async render({ exec, script, prepare, unit, strict, scene, outputPath, format, view, size }) {
    const result = await this.runScene({
      exec,
      script,
      prepare,
      unit,
      strict,
      scene,
      outputs: [{ kind: format, path: outputPath, label: 'path' }],
      ...(format === 'png' ? { view, size } : {}),
      renderTimeout: true,
    })
    const file = result.files[0]
    let width
    let height
    let png
    if (format === 'png') {
      png = await fsp.readFile(file.absolute)
      const dimensions = pngSize(png)
      width = dimensions?.width
      height = dimensions?.height
    }
    return {
      value: {
        ok: true,
        transport: result.transport,
        runtime: result.runtime,
        unit: result.summary.unit ?? unit,
        path: file.path,
        format,
        bytes: file.bytes,
        ...(width === undefined ? {} : { width }),
        ...(height === undefined ? {} : { height }),
        parts: result.summary.parts,
        partsTotal: result.summary.partsTotal,
        warnings: result.summary.warnings,
        files: publicFiles(result.files),
      },
      png,
      pngPath: format === 'png' ? file.absolute : undefined,
    }
  }

  /** `sculta_spec`: the language reference, cached per topic and dialect. */
  async spec({ exec, topic, dialect, gbnf }) {
    const key = `${topic}|${dialect}|${gbnf ? 'gbnf' : 'text'}`
    if (this.specCache.has(key)) return { value: this.specCache.get(key) }
    const root = await this.workspaceRoot(exec)
    const launcher = resolveCliLauncher(this.config, root)
    const temp = await (await this.guardFor(root)).createTempDir()
    try {
      const result = await runProcess(launcher, specArgs({ topic, dialect, gbnf }), {
        cwd: temp,
        stdoutPath: path.join(temp, 'stdout.log'),
        stderrPath: path.join(temp, 'stderr.log'),
        timeoutMs: this.config.timeoutMs,
        signal: exec?.signal,
        env: childEnvironment(this.config),
        maxBytes: Math.max(this.config.maxOutputBytes * 4, 1024 * 1024),
      })
      if (result.exitCode !== 0) {
        throw new ScultaError(
          formatFailure('spec', {
            exitCode: result.exitCode,
            stderr: result.stderr,
            stdout: result.stdout,
            runtime: launcher.label,
          }),
          { code: 'SCULTA_FAILED', exitCode: result.exitCode },
        )
      }
      const text = truncate(result.stdout.trim(), this.config.maxOutputBytes)
      const value = {
        ok: true,
        runtime: launcher.label,
        topic: topic ?? '',
        dialect,
        gbnf: gbnf === true,
        bytes: Buffer.byteLength(text, 'utf8'),
        text,
      }
      this.specCache.set(key, value)
      return { value }
    } finally {
      await (await this.guardFor(root)).removeTempDir(temp).catch(() => {})
    }
  }

  /** Copy an input into the temporary directory under a safe name. */
  async stageImport(temp, input, index = 0) {
    const extension = input.extension
    const name = `${index === 0 ? 'input' : `input-${index}`}-${Math.random().toString(36).slice(2, 8)}.${extension}`
    await fsp.copyFile(input.absolute, path.join(temp, name))
    return name
  }

  /** The operations for `sculta_mesh`. */
  operations(options) {
    return meshOperations(options)
  }

  dispose() {
    this.guards.clear()
    this.specCache.clear()
  }
}

/** A short action label for a script, used in fallback errors. */
function describeAction(script) {
  const first = String(script).split(/\r?\n/u).find(line => line.trim() !== '') ?? ''
  return first.length > 60 ? `${first.slice(0, 60)}…` : first
}

/** Strip the host-only absolute path before a file entry becomes a canonical value. */
function publicFiles(files) {
  return files.map(({ path: filePath, bytes, format }) => ({ path: filePath, bytes, format }))
}
