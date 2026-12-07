/**
 * Plugin configuration: defaults, validation, and the enums shared with tool schemas.
 *
 * Configuration is plain JSON in `cordis.patch.yml`. Validation runs once when
 * the plugin activates, so a typo fails activation with a message that names
 * the key instead of surfacing later on an unrelated tool call.
 */

import { ConfigError } from './errors.js'

/** Model units Sculta accepts for `--unit`. */
export const UNITS = Object.freeze(['m', 'cm', 'mm', 'um', 'in', 'ft'])

/** Preview camera views Sculta accepts for `--view`. */
export const VIEWS = Object.freeze(['quad', 'front', 'back', 'right', 'left', 'top', 'iso'])

/** How the plugin locates a sculta executable. */
export const RUNTIMES = Object.freeze(['auto', 'binary', 'node', 'npx'])

/** Transport used to invoke sculta. */
export const TRANSPORTS = Object.freeze(['cli', 'mcp'])

/** Mesh formats the exporters write; `.png` and `.svg` belong to `sculta_render`. */
export const MESH_FORMATS = Object.freeze(['glb', 'obj', 'stl', '3mf', 'step', 'blend'])

/** Spec topics the `spec` subcommand and MCP `inspect` accept. */
export const SPEC_TOPICS = Object.freeze(['deform', 'curves', 'uv', 'normals', 'remesh', 'scene'])

/** Sculta-Pipe dialects. */
export const DIALECTS = Object.freeze(['pipe', 'compact'])

/** Every recognized configuration key and its default. */
export const DEFAULT_CONFIG = Object.freeze({
  /** `auto` probes binaryPath, PATH, a local sculta-3d install, then npx. */
  runtime: 'auto',
  /** Absolute path to a native `sculta` executable (prebuilt or `cargo build --release`). */
  binaryPath: '',
  /** Absolute path to `sculta-3d`'s `bin/sculta.mjs` for a local npm install. */
  nodeScript: '',
  /** Node-compatible executable used for `.mjs` entry points; defaults to the running Node. */
  nodePath: '',
  /** npm package npx runs when no binary or local install is configured. */
  npxPackage: 'sculta-3d@0.4.6',
  /** Allow npx to reach the npm registry when the package is not cached. */
  allowNetwork: true,
  /** `cli` runs one sculta process per call; `mcp` speaks JSON-RPC to sculta-mcp. */
  transport: 'cli',
  /** Path to `sculta-mcp` or its `sculta-mcp.mjs`; defaults to the transport's package. */
  mcpCommand: '',
  /** Workspace root every path is resolved against; defaults to the session working directory. */
  workspaceRoot: '',
  /** Output directory, absolute or relative to the workspace root. */
  outputDir: 'sculta-output',
  /** Extra directories imports may read from, absolute or relative to the workspace root. */
  allowedInputDirs: [],
  /** Extra environment variables for every sculta process, such as `BLENDER_BIN`. */
  env: {},
  /** Per-call wall clock limit for modeling and export work. */
  timeoutMs: 30_000,
  /** Per-call wall clock limit for render and draw work. */
  renderTimeoutMs: 60_000,
  /** Largest script accepted, in bytes. */
  maxScriptBytes: 262_144,
  /** Longest sculta diagnostic text returned to the model, in bytes. */
  maxOutputBytes: 65_536,
  /** Default model unit when a call omits `unit`. */
  defaultUnit: 'm',
  /** Largest PNG requested from a render. */
  maxRenderSize: 4096,
  /** Largest single output file the plugin will publish, in bytes. */
  maxOutputFileBytes: 268_435_456,
  /** Parts summarized in a tool result; the rest are counted but omitted. */
  maxParts: 64,
  /** Keep per-call temporary directories for debugging instead of deleting them. */
  keepTemp: false,
  /** Write a live preview feed for the session after each modeling step. */
  livePreview: true,
  /** Wait this long after the last step before rendering, coalescing bursts. */
  livePreviewDebounceMs: 300,
  /** Never render live previews more often than this, in milliseconds. */
  livePreviewMinIntervalMs: 1_200,
  /** PNG edge length for the live preview. */
  livePreviewSize: 512,
  /** Camera view for the live preview. */
  livePreviewView: 'iso',
})

const INTEGER_BOUNDS = Object.freeze({
  timeoutMs: [1_000, 600_000],
  renderTimeoutMs: [1_000, 600_000],
  maxScriptBytes: [1_024, 8 * 1024 * 1024],
  maxOutputBytes: [1_024, 4 * 1024 * 1024],
  maxRenderSize: [64, 8_192],
  maxOutputFileBytes: [1_024, 4 * 1024 * 1024 * 1024],
  maxParts: [1, 256],
  livePreviewDebounceMs: [0, 10_000],
  livePreviewMinIntervalMs: [0, 60_000],
  livePreviewSize: [128, 8_192],
})

function fail(message) {
  throw new ConfigError(message)
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function stringValue(key, value, { allowEmpty = false } = {}) {
  if (typeof value !== 'string') fail(`"${key}" must be a string`)
  const trimmed = value.trim()
  if (!allowEmpty && trimmed === '') fail(`"${key}" must not be empty`)
  if (trimmed.includes('\u0000')) fail(`"${key}" must not contain NUL`)
  return trimmed
}

function enumValue(key, value, allowed) {
  if (!allowed.includes(value)) fail(`"${key}" must be one of ${allowed.map(v => `"${v}"`).join(', ')}`)
  return value
}

function booleanValue(key, value) {
  if (typeof value !== 'boolean') fail(`"${key}" must be true or false`)
  return value
}

function integerValue(key, value) {
  if (typeof value !== 'number' || !Number.isInteger(value)) fail(`"${key}" must be an integer`)
  const [min, max] = INTEGER_BOUNDS[key]
  if (value < min || value > max) fail(`"${key}" must be between ${min} and ${max}`)
  return value
}

/**
 * Validate raw plugin config.
 * @param {unknown} raw - the `config` value from the loader row.
 * @returns {Readonly<typeof DEFAULT_CONFIG>} validated configuration.
 */
export function normalizeConfig(raw) {
  if (raw === undefined || raw === null) raw = {}
  if (!isPlainObject(raw)) fail('configuration must be a JSON object')

  const unknown = Object.keys(raw).filter(key => !(key in DEFAULT_CONFIG))
  if (unknown.length > 0) {
    const keys = Object.keys(DEFAULT_CONFIG).join(', ')
    fail(`unknown key ${unknown.map(key => `"${key}"`).join(', ')}; recognized keys are ${keys}`)
  }

  const config = { ...DEFAULT_CONFIG }
  for (const [key, value] of Object.entries(raw)) {
    if (value === undefined) continue
    if (key === 'runtime') config.runtime = enumValue(key, value, RUNTIMES)
    else if (key === 'transport') config.transport = enumValue(key, value, TRANSPORTS)
    else if (key === 'defaultUnit') config.defaultUnit = enumValue(key, value, UNITS)
    else if (key === 'livePreviewView') config.livePreviewView = enumValue(key, value, VIEWS)
    else if (key === 'binaryPath' || key === 'nodeScript' || key === 'nodePath'
      || key === 'mcpCommand' || key === 'workspaceRoot') config[key] = stringValue(key, value, { allowEmpty: true })
    else if (key === 'npxPackage') config.npxPackage = stringValue(key, value)
    else if (key === 'outputDir') {
      config.outputDir = stringValue(key, value)
      if (config.outputDir.startsWith('.') && !config.outputDir.startsWith('..')) {
        // keep `./out` working; only normalize the redundant dot
        config.outputDir = config.outputDir.replace(/^\.\//u, '')
      }
    } else if (key === 'allowedInputDirs') {
      if (!Array.isArray(value)) fail('"allowedInputDirs" must be an array of path strings')
      config.allowedInputDirs = value.map((entry, index) => stringValue(`allowedInputDirs[${index}]`, entry))
    } else if (key === 'env') {
      if (!isPlainObject(value)) fail('"env" must be an object of name/value strings')
      for (const [name, entry] of Object.entries(value)) {
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(name)) fail(`"env" key "${name}" is not a valid environment variable name`)
        if (typeof entry !== 'string') fail(`"env.${name}" must be a string`)
        if (entry.includes('\u0000')) fail(`"env.${name}" must not contain NUL`)
      }
      config.env = Object.fromEntries(Object.entries(value).map(([name, entry]) => [name, entry]))
    } else if (key in INTEGER_BOUNDS) config[key] = integerValue(key, value)
    else if (key === 'allowNetwork' || key === 'keepTemp' || key === 'livePreview') config[key] = booleanValue(key, value)
    else fail(`key "${key}" is not implemented`)
  }

  if (config.runtime === 'binary' && config.binaryPath === '') {
    // A pathless binary runtime still searches PATH for `sculta`; failure is reported at call time.
  }
  if (config.runtime === 'node' && config.nodeScript === '' && config.nodePath === '') {
    // Both may be discovered from the workspace; failure is reported at call time with the exact candidate paths.
  }

  return Object.freeze(config)
}
