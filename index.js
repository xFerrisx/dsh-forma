/**
 * dsh-forma — a DeepSeek Harness Host plugin for the Sculta headless 3D modeling engine.
 *
 * Sculta (https://github.com/wrong-nebula/sculta, GPL-3.0-or-later) evaluates a
 * compact declarative pipe language into watertight polyhedral geometry. This
 * plugin exposes it as six agent tools:
 *
 *   sculta_eval     evaluate Sculta-Pipe and optionally export/render in one call
 *   sculta_inspect  read scene and mesh invariants, optionally with lint
 *   sculta_export   convert or export a model to glb/obj/stl/3mf/step/blend
 *   sculta_mesh     import a mesh and apply decimate/remesh/transform/boolean ops
 *   sculta_render   render a PNG preview or SVG blueprint for visual verification
 *   sculta_spec     load the Sculta-Pipe language reference
 *
 * The engine is invoked either through its CLI (native binary, local sculta-3d
 * npm install, or npx) or through its MCP server over stdio. All file access is
 * contained to the session workspace and the configured output directory.
 */

import { promises as fsp } from 'node:fs'
import { normalizeConfig, UNITS, VIEWS, SPEC_TOPICS, DIALECTS } from './lib/config.js'
import { ScultaError } from './lib/errors.js'
import { ScultaService, MESH_FORMATS } from './lib/sculta.js'
import { LivePreviewManager } from './lib/live.js'
import { extensionOf } from './lib/paths.js'
import { buildImportScript, meshFormat } from './lib/scripts.js'
import * as content from './lib/content.js'

/** Cordis plugin name used by loader diagnostics. */
export const name = 'dsh-forma'

/** The plugin cannot run without the tool registry; other services are optional. */
export const inject = ['tools']

// ---------------------------------------------------------------------------
// Shared schema fragments
// ---------------------------------------------------------------------------

const UNIT_PARAMETER = {
  type: 'string',
  enum: [...UNITS],
  description: 'Model unit for the scene (defaults to the plugin configuration, "m"). Use "mm" for millimetre parts.',
}

const STRICT_PARAMETER = {
  type: 'boolean',
  description: 'Reject a non-watertight or non-manifold result and roll the scene back (default true). Pass false only when converting a dirty imported mesh.',
}

const SCENE_PARAMETER = {
  type: 'boolean',
  description: 'Write every named part together instead of only the last-modified part.',
}

const VIEW_PARAMETER = {
  type: 'string',
  enum: [...VIEWS],
  description: 'Preview camera: quad (default), front, back, right, left, top, or iso.',
}

const NUMBER_TRIPLE = {
  type: 'array',
  items: { type: 'number' },
  minItems: 3,
  maxItems: 3,
}

const PART_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    name: { type: 'string', required: true },
    verts: { type: 'integer', required: true },
    faces: { type: 'integer', required: true },
    tris: { type: 'integer' },
    watertight: { type: 'boolean', required: true },
    nonManifoldEdges: { type: 'integer', required: true },
    boundaryEdges: { type: 'integer', required: true },
    euler: { type: 'integer', required: true },
    genus: { type: 'integer', required: true },
    volume: { type: 'number', required: true },
    surfaceArea: { type: 'number' },
    bboxMin: { type: 'array', required: true, items: { type: 'number' } },
    bboxMax: { type: 'array', required: true, items: { type: 'number' } },
    size: { type: 'array', required: true, items: { type: 'number' } },
    tags: { type: 'object' },
  },
}

const FILE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    path: { type: 'string', required: true },
    bytes: { type: 'integer', required: true },
    format: { type: 'string', required: true },
  },
}

const IMAGE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    attachmentId: { type: 'string', required: true },
    mediaType: { type: 'string', required: true },
    bytes: { type: 'integer', required: true },
    width: { type: 'integer', required: true },
    height: { type: 'integer', required: true },
  },
}

const LINT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    clean: { type: 'boolean', required: true },
    text: { type: 'string', required: true },
    findings: {
      type: 'array',
      required: true,
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          code: { type: 'string', required: true },
          severity: { type: 'string', required: true },
          part: { type: 'string', required: true },
          message: { type: 'string', required: true },
        },
      },
    },
    contacts: {
      type: 'array',
      required: true,
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          a: { type: 'string', required: true },
          b: { type: 'string', required: true },
          kind: { type: 'string', required: true },
        },
      },
    },
  },
}

const observationProperties = {
  ok: { type: 'boolean', required: true },
  transport: { type: 'string', required: true, enum: ['cli', 'mcp'] },
  runtime: { type: 'string', required: true },
  unit: { type: 'string', required: true },
  elapsedMs: { type: 'number', required: true },
  parts: { type: 'array', required: true, items: PART_SCHEMA },
  partsTotal: { type: 'integer', required: true },
  text: { type: 'string', required: true },
  diff: { type: 'string', required: true },
  warnings: { type: 'array', required: true, items: { type: 'string' } },
  files: { type: 'array', required: true, items: FILE_SCHEMA },
  lint: LINT_SCHEMA,
  image: IMAGE_SCHEMA,
}

const EVAL_OUTPUT = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ...observationProperties,
    scriptBytes: { type: 'integer', required: true },
  },
  required: ['ok', 'transport', 'runtime', 'unit', 'elapsedMs', 'parts', 'partsTotal', 'text', 'diff', 'warnings', 'files', 'scriptBytes'],
}

const INSPECT_OUTPUT = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ...observationProperties,
  },
  required: ['ok', 'transport', 'runtime', 'unit', 'elapsedMs', 'parts', 'partsTotal', 'text', 'diff', 'warnings', 'files'],
}

const MODEL_OUTPUT = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ok: { type: 'boolean', required: true },
    transport: { type: 'string', required: true, enum: ['cli', 'mcp'] },
    runtime: { type: 'string', required: true },
    unit: { type: 'string', required: true },
    source: { type: 'string', required: true, enum: ['script', 'file'] },
    elapsedMs: { type: 'number', required: true },
    format: { type: 'string', required: true },
    path: { type: 'string', required: true },
    bytes: { type: 'integer', required: true },
    parts: { type: 'array', required: true, items: PART_SCHEMA },
    partsTotal: { type: 'integer', required: true },
    text: { type: 'string', required: true },
    warnings: { type: 'array', required: true, items: { type: 'string' } },
    files: { type: 'array', required: true, items: FILE_SCHEMA },
  },
  required: ['ok', 'transport', 'runtime', 'unit', 'source', 'elapsedMs', 'format', 'path', 'bytes', 'parts', 'partsTotal', 'text', 'warnings', 'files'],
}

const RENDER_OUTPUT = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ok: { type: 'boolean', required: true },
    transport: { type: 'string', required: true, enum: ['cli', 'mcp'] },
    runtime: { type: 'string', required: true },
    unit: { type: 'string', required: true },
    path: { type: 'string', required: true },
    format: { type: 'string', required: true, enum: ['png', 'svg'] },
    bytes: { type: 'integer', required: true },
    width: { type: 'integer' },
    height: { type: 'integer' },
    parts: { type: 'array', required: true, items: PART_SCHEMA },
    partsTotal: { type: 'integer', required: true },
    warnings: { type: 'array', required: true, items: { type: 'string' } },
    files: { type: 'array', required: true, items: FILE_SCHEMA },
    image: IMAGE_SCHEMA,
  },
  required: ['ok', 'transport', 'runtime', 'unit', 'path', 'format', 'bytes', 'parts', 'partsTotal', 'warnings', 'files'],
}

const SPEC_OUTPUT = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ok: { type: 'boolean', required: true },
    runtime: { type: 'string', required: true },
    topic: { type: 'string', required: true },
    dialect: { type: 'string', required: true },
    gbnf: { type: 'boolean', required: true },
    bytes: { type: 'integer', required: true },
    text: { type: 'string', required: true },
  },
  required: ['ok', 'runtime', 'topic', 'dialect', 'gbnf', 'bytes', 'text'],
}

const SOURCE_PARAMETERS = {
  script: {
    type: 'string',
    description: 'Sculta-Pipe source. Pass this or input, not both.',
  },
  input: {
    type: 'string',
    description: 'Workspace-relative path to a .glb, .obj, or .stl model to import. Pass this or script, not both.',
  },
}

const OUTPUT_PATH_PARAMETER = {
  type: 'string',
  description: 'Destination inside the Sculta output directory (sculta-output by default), such as "bracket.glb". Parent directories are created.',
}

// ---------------------------------------------------------------------------
// Argument helpers
// ---------------------------------------------------------------------------

function argumentsOf(raw) {
  return raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
}

/**
 * Convert the readable per-property `required: true` form used above into
 * standard JSON Schema `required` arrays, which is what the registry validates
 * for a raw tool definition.
 */
export function jsonSchema(node) {
  if (Array.isArray(node)) return node.map(jsonSchema)
  if (node === null || typeof node !== 'object') return node
  const out = {}
  for (const [key, value] of Object.entries(node)) out[key] = jsonSchema(value)
  if (out.type === 'object' && out.properties !== null && typeof out.properties === 'object') {
    const required = Array.isArray(out.required) ? [...out.required] : []
    for (const [name, property] of Object.entries(out.properties)) {
      if (property !== null && typeof property === 'object' && property.required === true) {
        required.push(name)
        delete property.required
      }
    }
    if (required.length > 0) out.required = [...new Set(required)]
    else delete out.required
  }
  return out
}

/** Require exactly one of `script` or `input`. */
function requireSource(args) {
  const hasScript = typeof args.script === 'string' && args.script.trim() !== ''
  const hasInput = typeof args.input === 'string' && args.input.trim() !== ''
  if (hasScript && hasInput) {
    throw new ScultaError('pass either "script" or "input", not both', { code: 'INVALID_ARGUMENT' })
  }
  if (!hasScript && !hasInput) {
    throw new ScultaError(
      'pass "script" (Sculta-Pipe source) or "input" (a workspace .glb/.obj/.stl model)',
      { code: 'INVALID_ARGUMENT' },
    )
  }
  return hasScript ? { kind: 'script' } : { kind: 'file' }
}

/** Resolve the render format from an explicit value or the destination extension. */
function renderFormat(format, outputPath) {
  const fromPath = extensionOf(outputPath)
  const chosen = format ?? fromPath
  if (chosen !== 'png' && chosen !== 'svg') {
    throw new ScultaError(`preview path must end in .png or .svg; got "${outputPath}"`, { code: 'INVALID_ARGUMENT' })
  }
  if (fromPath !== '' && fromPath !== chosen) {
    throw new ScultaError(`path "${outputPath}" does not match format "${chosen}"`, { code: 'INVALID_ARGUMENT' })
  }
  return chosen
}

/** Reject an unexpected legacy `format` value before the engine starts. */
function requireMeshFormat(format, outputPath) {
  return meshFormat(format, outputPath)
}

/** Load an image attachment when the service and model support images. */
async function attachPreview(ctx, exec, absolutePath, name) {
  if (absolutePath === undefined) return undefined
  const attachments = ctx.get?.('attachments')
  if (attachments === undefined || typeof attachments.saveImages !== 'function') return undefined
  if (!(await modelAcceptsImages(ctx, exec))) return undefined
  try {
    const data = await fsp.readFile(absolutePath)
    const refs = await attachments.saveImages([{ data, mediaType: 'image/png', name }])
    const ref = refs?.[0]
    if (ref === undefined) return undefined
    return {
      attachmentId: String(ref.attachmentId),
      mediaType: ref.mediaType ?? 'image/png',
      bytes: Number(ref.bytes ?? data.length),
      width: Number(ref.width ?? 0),
      height: Number(ref.height ?? 0),
    }
  } catch {
    // A preview that cannot be attached is still written to the workspace.
    return undefined
  }
}

/** Whether the current model route declares image input; unknown routes are allowed. */
async function modelAcceptsImages(ctx, exec) {
  const llm = ctx.get?.('llm')
  const agent = exec?.agent
  if (llm === undefined || agent === undefined) return true
  try {
    const header = agent.session?.requestHeader?.()?.config
    const model = header?.model ?? agent.options?.model
    const provider = header?.provider ?? agent.options?.provider
    if (model === undefined || provider === undefined) return true
    const info = await llm.resolveModelInfo(provider, model, exec.signal)
    const modalities = Array.isArray(info?.inputModalities) ? info.inputModalities : []
    return modalities.includes('image')
  } catch {
    return true
  }
}

/** A prepare hook that stages one imported model inside the temporary directory. */
function importPrepare(service, args, operations) {
  return async ({ temp, guard }) => {
    const input = await guard.inputPath(args.input, { extensions: ['glb', 'obj', 'stl'], label: 'input' })
    const name = await service.stageImport(temp, input)
    return buildImportScript({ inputName: name, operations })
  }
}

// ---------------------------------------------------------------------------
// Tool definitions
// ---------------------------------------------------------------------------

/** Tool factories. Each receives the plugin services it needs. */
const TOOLS = [
  {
    create({ ctx, config, service, live }) {
      return {
        name: 'sculta_eval',
        description:
          'Evaluate Sculta-Pipe source into watertight 3D geometry and optionally export a mesh, render a PNG, or draw an SVG in the same call. ' +
          'Returns per-part invariants (vertices, faces, watertightness, non-manifold edges, genus, volume, bounding box, selector tags) so geometry can be verified without opening a viewer. ' +
          'Use strict=true (default) for deliverable parts. Outputs are written inside the Sculta output directory; paths are relative to it. ' +
          'Sculta numbers default to metres, so start millimetre parts with units("mm") or pass unit="mm".',
        parameters: {
          type: 'object',
          properties: {
            script: { type: 'string', required: true, description: 'Sculta-Pipe source, for example "flange = box(40, 20, 4, z0=0) | cut(cyl(5, 12))".' },
            unit: UNIT_PARAMETER,
            strict: STRICT_PARAMETER,
            scene: SCENE_PARAMETER,
            export: { ...OUTPUT_PATH_PARAMETER, description: `${OUTPUT_PATH_PARAMETER.description} Mesh formats: ${MESH_FORMATS.join(', ')}.` },
            render: { ...OUTPUT_PATH_PARAMETER, description: 'PNG preview destination inside the output directory.' },
            draw: { ...OUTPUT_PATH_PARAMETER, description: 'SVG technical drawing destination inside the output directory.' },
            view: VIEW_PARAMETER,
            size: { type: 'integer', description: 'PNG edge length in pixels (default 512).' },
            lint: { type: 'boolean', description: 'Append Sculta craftsmanship lint and the assembly contact graph.' },
          },
          required: ['script'],
        },
        output: {
          schema: EVAL_OUTPUT,
          render: (args, value) => [
            ...content.renderEval(args, value),
            ...(value.image === undefined ? [] : content.imageBlock(value.image)),
          ],
        },
        isConcurrencySafe: () => false,
        timeoutMs: Math.max(config.timeoutMs, config.renderTimeoutMs) + 10_000,
        async execute(rawArgs, exec) {
          const args = argumentsOf(rawArgs)
          const unit = args.unit ?? config.defaultUnit
          try {
            const result = await service.eval({
              exec,
              script: args.script,
              unit,
              strict: args.strict !== false,
              scene: args.scene === true,
              exportPath: args.export,
              renderPath: args.render,
              drawPath: args.draw,
              view: args.view,
              size: args.render === undefined ? undefined : clampSize(args.size, config.maxRenderSize),
              lint: args.lint === true,
            })
            await live?.update({
              exec,
              tool: 'sculta_eval',
              source: { script: args.script },
              value: result.value,
              unit: result.value.unit ?? unit,
              outputPath: args.export,
            })
            if (result.imagePath !== undefined) {
              result.value.image = await attachPreview(ctx, exec, result.imagePath, 'sculta-preview.png')
              if (result.value.image === undefined) delete result.value.image
            }
            return result.value
          } catch (error) {
            await live?.fail({ exec, tool: 'sculta_eval', error })
            throw error
          }
        },
      }
    },
  },

  {
    create({ config, service }) {
      return {
        name: 'sculta_inspect',
        description:
          'Inspect a Sculta-Pipe model or an imported .glb/.obj/.stl mesh without writing files. ' +
          'Returns per-part topology and geometry facts: vertex/face/triangle counts, watertightness, non-manifold and boundary edges, Euler characteristic, genus, volume, surface area, bounding box, size, and selector tags. ' +
          'Set lint=true for deterministic craftsmanship checks and pairwise assembly contacts (INTERSECTING, CONTACT, NEAR_GAP, DISJOINT). ' +
          'Pass exactly one of script or input.',
        parameters: {
          type: 'object',
          properties: {
            ...SOURCE_PARAMETERS,
            unit: UNIT_PARAMETER,
            strict: STRICT_PARAMETER,
            scene: { ...SCENE_PARAMETER, description: 'Inspect every named part instead of only the last-modified part.' },
            lint: { type: 'boolean', description: 'Run Sculta craftsmanship lint and the assembly contact graph.' },
          },
        },
        output: {
          schema: INSPECT_OUTPUT,
          render: (args, value) => content.renderInspect(args, value),
        },
        isConcurrencySafe: () => false,
        timeoutMs: config.timeoutMs + 10_000,
        async execute(rawArgs, exec) {
          const args = argumentsOf(rawArgs)
          const source = requireSource(args)
          const unit = args.unit ?? config.defaultUnit
          const prepared = source.kind === 'file' ? importPrepare(service, args, []) : undefined
          const result = await service.inspect({
            exec,
            ...(source.kind === 'script' ? { script: args.script } : {}),
            prepare: prepared,
            unit,
            strict: args.strict !== false,
            scene: args.scene === true,
            lint: args.lint === true,
          })
          return result.value
        },
      }
    },
  },

  {
    create({ config, service, live }) {
      return {
        name: 'sculta_export',
        description:
          'Export or convert a model to glb, obj, stl, 3mf, step, or blend. ' +
          'Give a Sculta-Pipe script or a workspace .glb/.obj/.stl input (pass exactly one). ' +
          'The output path is relative to the Sculta output directory. Use scene=true for multi-part assemblies; without it only the last-modified part is written. ' +
          'Native sculta is required to import an existing file; the WASM sculta-3d runtime rejects load().',
        parameters: {
          type: 'object',
          properties: {
            ...SOURCE_PARAMETERS,
            path: { type: 'string', required: true, description: 'Output path inside the Sculta output directory, such as "bracket.step". The extension selects the format.' },
            format: { type: 'string', enum: [...MESH_FORMATS], description: 'Output format; inferred from path when omitted.' },
            unit: UNIT_PARAMETER,
            strict: STRICT_PARAMETER,
            scene: SCENE_PARAMETER,
          },
          required: ['path'],
        },
        output: {
          schema: MODEL_OUTPUT,
          render: (args, value) => content.renderModel(args, value),
        },
        isConcurrencySafe: () => false,
        timeoutMs: config.timeoutMs + 10_000,
        async execute(rawArgs, exec) {
          const args = argumentsOf(rawArgs)
          const source = requireSource(args)
          const unit = args.unit ?? config.defaultUnit
          const format = requireMeshFormat(args.format, args.path)
          const prepared = source.kind === 'file' ? importPrepare(service, args, []) : undefined
          try {
            const result = await service.writeModel({
              exec,
              ...(source.kind === 'script' ? { script: args.script } : {}),
              prepare: prepared,
              unit,
              strict: args.strict !== false,
              scene: args.scene === true,
              outputPath: args.path,
              format,
              source: source.kind === 'file' ? 'file' : 'script',
            })
            await live?.update({
              exec,
              tool: 'sculta_export',
              source: source.kind === 'file' ? { prepare: prepared } : { script: args.script },
              value: result.value,
              unit: result.value.unit ?? unit,
              outputPath: args.path,
            })
            return result.value
          } catch (error) {
            await live?.fail({ exec, tool: 'sculta_export', error })
            throw error
          }
        },
      }
    },
  },

  {
    create({ config, service, live }) {
      return {
        name: 'sculta_mesh',
        description:
          'Import a workspace .glb/.obj/.stl mesh, apply mesh and boolean operations, and write the result. ' +
          'Structured operations run in a fixed order: decimate, remesh, scale, rotate, translate, then the raw pipeline. ' +
          'pipeline accepts Sculta-Pipe operations only, each starting with "|", for example "| cut(cyl(3, 20), at=[(0,0,0)])" (boolean subtraction) or "| bevel(vertical, 0.2, segs=2)". ' +
          'Native sculta is required to import an existing file; the WASM sculta-3d runtime rejects load().',
        parameters: {
          type: 'object',
          properties: {
            input: { type: 'string', required: true, description: 'Workspace-relative path to a .glb, .obj, or .stl mesh.' },
            output: { type: 'string', required: true, description: 'Output path inside the Sculta output directory, such as "decimated.glb".' },
            format: { type: 'string', enum: [...MESH_FORMATS], description: 'Output format; inferred from output when omitted.' },
            unit: UNIT_PARAMETER,
            strict: STRICT_PARAMETER,
            decimate: { type: 'number', description: 'QEM decimation ratio from 0 to 1; 0.5 keeps half the faces.' },
            remesh: { type: 'number', description: 'Voxel remesh size in model units.' },
            scale: { ...NUMBER_TRIPLE, description: 'Scale factors [x, y, z].' },
            rotate: { ...NUMBER_TRIPLE, description: 'Rotation in degrees [rx, ry, rz].' },
            translate: { ...NUMBER_TRIPLE, description: 'Translation [x, y, z] in model units.' },
            pipeline: { type: 'string', description: 'Extra Sculta-Pipe operations, one per line, each starting with "|".' },
          },
          required: ['input', 'output'],
        },
        output: {
          schema: MODEL_OUTPUT,
          render: (args, value) => content.renderModel(args, value),
        },
        isConcurrencySafe: () => false,
        timeoutMs: config.timeoutMs + 10_000,
        async execute(rawArgs, exec) {
          const args = argumentsOf(rawArgs)
          if (typeof args.input !== 'string' || args.input.trim() === '') {
            throw new ScultaError('input is required: pass a workspace .glb/.obj/.stl path', { code: 'INVALID_ARGUMENT' })
          }
          if (typeof args.output !== 'string' || args.output.trim() === '') {
            throw new ScultaError('output is required: pass a destination inside the Sculta output directory', { code: 'INVALID_ARGUMENT' })
          }
          const unit = args.unit ?? config.defaultUnit
          const format = requireMeshFormat(args.format, args.output)
          const operations = service.operations({
            decimate: args.decimate,
            remesh: args.remesh,
            scale: args.scale,
            rotate: args.rotate,
            translate: args.translate,
            pipeline: args.pipeline,
          })
          const prepare = importPrepare(service, args, operations)
          try {
            const result = await service.writeModel({
              exec,
              prepare,
              unit,
              strict: args.strict !== false,
              scene: false,
              outputPath: args.output,
              format,
              source: 'file',
            })
            await live?.update({
              exec,
              tool: 'sculta_mesh',
              source: { prepare },
              value: result.value,
              unit: result.value.unit ?? unit,
              outputPath: args.output,
            })
            return result.value
          } catch (error) {
            await live?.fail({ exec, tool: 'sculta_mesh', error })
            throw error
          }
        },
      }
    },
  },

  {
    create({ ctx, config, service }) {
      return {
        name: 'sculta_render',
        description:
          'Render a Sculta-Pipe model or an imported mesh to a PNG studio preview (quad, front, back, right, left, top, or iso view) or an SVG technical blueprint, for visual verification. ' +
          'The file is written inside the Sculta output directory and a PNG is attached to the result when the current model accepts images. ' +
          'Pass exactly one of script or input. PNG renders are zero-GPU and typically a few milliseconds; use size to control the edge length.',
        parameters: {
          type: 'object',
          properties: {
            ...SOURCE_PARAMETERS,
            path: { type: 'string', required: true, description: 'Preview destination inside the Sculta output directory, ending in .png or .svg.' },
            format: { type: 'string', enum: ['png', 'svg'], description: 'Preview format; inferred from path when omitted.' },
            unit: UNIT_PARAMETER,
            strict: STRICT_PARAMETER,
            scene: { ...SCENE_PARAMETER, description: 'Render every named part together instead of only the last-modified part.' },
            view: VIEW_PARAMETER,
            size: { type: 'integer', description: 'PNG edge length in pixels (default 512, up to the configured maximum).' },
          },
          required: ['path'],
        },
        output: {
          schema: RENDER_OUTPUT,
          render: (args, value) => [
            ...content.renderRender(args, value),
            ...(value.image === undefined ? [] : content.imageBlock(value.image)),
          ],
        },
        isConcurrencySafe: () => false,
        timeoutMs: config.renderTimeoutMs + 10_000,
        async execute(rawArgs, exec) {
          const args = argumentsOf(rawArgs)
          const source = requireSource(args)
          const unit = args.unit ?? config.defaultUnit
          const format = renderFormat(args.format, args.path)
          const size = format === 'png' ? clampSize(args.size, config.maxRenderSize) : undefined
          const prepared = source.kind === 'file' ? importPrepare(service, args, []) : undefined
          const result = await service.render({
            exec,
            ...(source.kind === 'script' ? { script: args.script } : {}),
            prepare: prepared,
            unit,
            strict: args.strict !== false,
            scene: args.scene === true,
            outputPath: args.path,
            format,
            view: format === 'png' ? args.view ?? 'quad' : undefined,
            size,
          })
          if (format === 'png') {
            result.value.image = await attachPreview(ctx, exec, result.pngPath, 'sculta-preview.png')
            if (result.value.image === undefined) delete result.value.image
          }
          return result.value
        },
      }
    },
  },

  {
    create({ config, service }) {
      return {
        name: 'sculta_spec',
        description:
          'Load the Sculta-Pipe language reference: primitives, operations, selectors, transforms, materials, and query functions. ' +
          'Call it before writing a non-trivial model, or with a topic for advanced capabilities. Returns text only.',
        parameters: {
          type: 'object',
          properties: {
            topic: { type: 'string', enum: [...SPEC_TOPICS], description: 'Advanced topic; omit for the core reference.' },
            dialect: { type: 'string', enum: [...DIALECTS], description: 'Sculta-Pipe (pipe, default) or compact Sculta-DSL (compact).' },
            gbnf: { type: 'boolean', description: 'Return the GBNF grammar for constrained decoding instead of prose.' },
          },
        },
        output: {
          schema: SPEC_OUTPUT,
          render: (args, value) => content.renderSpec(args, value),
        },
        isConcurrencySafe: () => true,
        timeoutMs: config.timeoutMs + 10_000,
        async execute(rawArgs, exec) {
          const args = argumentsOf(rawArgs)
          const result = await service.spec({
            exec,
            topic: args.topic,
            dialect: args.dialect ?? 'pipe',
            gbnf: args.gbnf === true,
          })
          return result.value
        },
      }
    },
  },
]

/** Keep a requested preview size inside the configured range. */
function clampSize(size, max) {
  if (size === undefined) return undefined
  if (!Number.isInteger(size)) throw new ScultaError('size must be an integer pixel edge length', { code: 'INVALID_ARGUMENT' })
  if (size < 64) throw new ScultaError('size must be at least 64 pixels', { code: 'INVALID_ARGUMENT' })
  if (size > max) throw new ScultaError(`size must be at most ${max} pixels (sculta.maxRenderSize)`, { code: 'INVALID_ARGUMENT' })
  return size
}

// ---------------------------------------------------------------------------
// Plugin entry point
// ---------------------------------------------------------------------------

/**
 * Register the Sculta tools for the lifetime of the plugin.
 * @param {object} ctx - Cordis context.
 * @param {unknown} [rawConfig] - plugin configuration from the loader row.
 */
export function apply(ctx, rawConfig) {
  const config = normalizeConfig(rawConfig)
  const service = new ScultaService(ctx, config)
  const live = config.livePreview ? new LivePreviewManager({ config, service }) : undefined

  const register = () => {
    const disposers = []
    const offDisposed = typeof ctx.on === 'function'
      ? ctx.on('agent/disposed', ({ agent }) => {
        const sessionId = agent?.session?.id
        if (sessionId !== undefined) void live?.cleanup(sessionId)
      })
      : undefined
    for (const tool of TOOLS) {
      const definition = tool.create({ ctx, config, service, live })
      // Tool schemas are written with per-property `required: true` for readability;
      // the registry validates raw JSON Schema, which needs `required` arrays.
      definition.parameters = jsonSchema(definition.parameters)
      definition.output = { ...definition.output, schema: jsonSchema(definition.output.schema) }
      disposers.push(ctx.tools.register(definition))
    }
    return () => {
      for (const dispose of disposers) {
        try {
          dispose?.()
        } catch {
          // a registration already disposed by the loader
        }
      }
      offDisposed?.()
      void live?.dispose()
      service.dispose()
    }
  }

  return typeof ctx.effect === 'function' ? ctx.effect(register) : register()
}
