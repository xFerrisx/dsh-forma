#!/usr/bin/env node
/**
 * Standalone verification harness for dsh-forma.
 *
 * Runs the real engine through the plugin's own service layer, checks the
 * canonical results, and prints one PASS line per capability. Use it after
 * installing the bundle or changing the runtime configuration.
 *
 *   node scripts/verify.mjs
 *   node scripts/verify.mjs --transport mcp
 *   node scripts/verify.mjs --runtime C:/tools/sculta/node_modules/sculta-3d/bin/sculta.mjs
 *
 * Exit codes: 0 all checks passed, 1 a check failed, 2 no sculta runtime found.
 */

import assert from 'node:assert/strict'
import { promises as fsp } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { normalizeConfig } from '../lib/config.js'
import { ScultaService, pngSize } from '../lib/sculta.js'

const pluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const argv = process.argv.slice(2)

function option(name, fallback) {
  const index = argv.indexOf(`--${name}`)
  return index >= 0 && argv[index + 1] !== undefined ? argv[index + 1] : fallback
}

const transport = option('transport', 'cli')
if (transport !== 'cli' && transport !== 'mcp') {
  console.error(`unknown transport "${transport}"; use cli or mcp`)
  process.exit(2)
}

async function findRuntime() {
  const explicit = option('runtime', process.env.DSH_SCULTA_TEST_RUNTIME)
  const candidates = [
    explicit,
    path.resolve(pluginRoot, '..', 'sculta-runtime', 'node_modules', 'sculta-3d', 'bin', 'sculta.mjs'),
    path.resolve(pluginRoot, 'node_modules', 'sculta-3d', 'bin', 'sculta.mjs'),
  ].filter(candidate => typeof candidate === 'string' && candidate !== '')
  for (const candidate of candidates) {
    try {
      if ((await fsp.stat(candidate)).isFile()) return candidate
    } catch {
      // try the next candidate
    }
  }
  return undefined
}

const runtime = await findRuntime()
if (runtime === undefined) {
  console.error('no sculta-3d runtime found. Install it with `npm install sculta-3d` in the workspace,')
  console.error('build a native binary with `cargo build --release`, or pass --runtime <bin/sculta.mjs>.')
  process.exit(2)
}

const workspace = await fsp.mkdtemp(path.join(os.tmpdir(), 'dsh-forma-verify-'))
const config = normalizeConfig({
  runtime: 'node',
  nodeScript: runtime,
  transport,
  workspaceRoot: workspace,
  outputDir: 'verify-output',
  timeoutMs: 120_000,
  renderTimeoutMs: 120_000,
})
const service = new ScultaService({ get: () => undefined }, config)
const exec = { signal: new AbortController().signal }
const passed = []

function pass(label, detail) {
  passed.push(label)
  console.log(`PASS ${label}${detail === undefined ? '' : ` — ${detail}`}`)
}

try {
  const script = await fsp.readFile(path.join(pluginRoot, 'examples', 'flange.sculta'), 'utf8')

  const evaluated = await service.eval({
    exec, script, unit: 'mm', strict: true, scene: false,
    exportPath: 'flange.glb', renderPath: 'flange.png', view: 'quad', size: 256,
  })
  assert.equal(evaluated.value.partsTotal, 1)
  assert.equal(evaluated.value.unit, 'mm')
  assert.equal(evaluated.value.parts[0].watertight, true)
  assert.equal(evaluated.value.parts[0].genus, 5)
  assert.equal(evaluated.value.files.length, 2)
  const png = await fsp.readFile(evaluated.imagePath)
  assert.deepEqual(pngSize(png), { width: 256, height: 256 })
  pass('eval + glb export + png render', `${evaluated.value.elapsedMs.toFixed(1)} ms, ${evaluated.value.files.length} files`)

  const inspected = await service.inspect({ exec, script, unit: 'mm', strict: true, scene: true, lint: true })
  assert.equal(inspected.value.parts[0].watertight, true)
  assert.ok(inspected.value.lint !== undefined)
  pass('inspect with lint', `clean=${inspected.value.lint.clean}`)

  const exported = await service.writeModel({
    exec, script, unit: 'mm', strict: true, scene: false, outputPath: 'flange.step', format: 'step', source: 'script',
  })
  const step = await fsp.readFile(path.join(workspace, exported.value.path), 'utf8')
  assert.match(step, /ISO-10303-21/u)
  pass('analytic step export', `${exported.value.bytes} bytes`)

  const svg = await service.render({
    exec, script, unit: 'mm', strict: true, scene: false, outputPath: 'flange.svg', format: 'svg',
  })
  assert.ok(svg.value.bytes > 1_000)
  pass('svg blueprint', `${svg.value.bytes} bytes`)

  const spec = await service.spec({ exec, topic: '', dialect: 'pipe', gbnf: false })
  assert.match(spec.value.text, /Sculta-Pipe/u)
  pass('language reference', `${spec.value.bytes} bytes`)

  await assert.rejects(
    service.eval({ exec, script: 'bad = box(1, 1, 1) | cut(box(1, 1, 1))', unit: 'm', strict: true, scene: false }),
    /sculta (?:MCP )?eval failed/u,
  )
  pass('strict failure is reported clearly')

  await assert.rejects(
    service.eval({ exec, script, unit: 'mm', strict: true, scene: false, exportPath: '../escape.glb' }),
    /escapes the output directory/u,
  )
  pass('output containment rejects traversal')

  console.log(`\n${passed.length} checks passed (${transport} transport, ${runtime})`)
} catch (error) {
  console.error(`\nFAIL ${error.name ?? 'Error'}: ${error.message}`)
  if (transport === 'mcp' && /EPERM|pipe/u.test(error.message)) {
    console.error('The MCP transport needs a shell that can create pipes; run this outside a restricted sandbox.')
  }
  process.exitCode = 1
} finally {
  service.dispose()
  if (argv.includes('--keep')) console.log(`output kept at ${workspace}`)
  else await fsp.rm(workspace, { recursive: true, force: true }).catch(() => {})
}
