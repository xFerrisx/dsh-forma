/**
 * End-to-end verification against a real sculta runtime.
 *
 * The test uses a local `sculta-3d` npm install (WASM). It runs when one is
 * available and skips with a clear reason otherwise. Set
 * DSH_SCULTA_TEST_RUNTIME to an explicit `bin/sculta.mjs` path to override the
 * search. A native `sculta` binary can be used by pointing the environment
 * variable at it only if it is a `.mjs` script; native binaries are covered by
 * the manual verification steps in scripts/verify.mjs.
 */

import assert from 'node:assert/strict'
import { promises as fsp } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { normalizeConfig } from '../lib/config.js'
import { ScultaService, pngSize } from '../lib/sculta.js'
import { buildImportScript } from '../lib/scripts.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const pluginRoot = path.resolve(here, '..')

/** Locate a sculta-3d `bin/sculta.mjs`, if one is installed near the plugin. */
async function findRuntime() {
  const candidates = [
    process.env.DSH_SCULTA_TEST_RUNTIME,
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

test('the plugin verifies models end to end', { skip: runtime === undefined && 'install sculta-3d or set DSH_SCULTA_TEST_RUNTIME' }, async (t) => {
  const workspace = await fsp.mkdtemp(path.join(os.tmpdir(), 'dsh-forma-e2e-'))
  t.after(() => fsp.rm(workspace, { recursive: true, force: true }))
  const config = normalizeConfig({
    runtime: 'node',
    nodeScript: runtime,
    workspaceRoot: workspace,
    outputDir: 'out',
    timeoutMs: 120_000,
    renderTimeoutMs: 120_000,
  })
  const ctx = { get: () => undefined }
  const service = new ScultaService(ctx, config)
  const exec = { signal: new AbortController().signal }
  t.after(() => service.dispose())

  const script = [
    'units("mm")',
    'base = box(40, 20, 4, z0=0)',
    '  | cut(cyl(5, 12))',
    '  | mat("steel", color=(0.6, 0.7, 0.85), metallic=0.9, roughness=0.25)',
  ].join('\n')

  // 1. Evaluate, export, and render in one call.
  const evaluated = await service.eval({
    exec,
    script,
    unit: 'mm',
    strict: true,
    scene: false,
    exportPath: 'flange.glb',
    renderPath: 'flange.png',
    drawPath: 'flange.svg',
    view: 'iso',
    size: 256,
  })
  assert.equal(evaluated.value.transport, 'cli')
  assert.equal(evaluated.value.partsTotal, 1)
  const part = evaluated.value.parts[0]
  assert.equal(part.name, 'base')
  assert.equal(part.watertight, true)
  assert.equal(part.nonManifoldEdges, 0)
  assert.equal(part.genus, 1)
  assert.ok(part.volume > 2000 && part.volume < 3300, `unexpected volume ${part.volume}`)
  assert.deepEqual(part.size, [40, 20, 4])
  assert.equal(evaluated.value.files.length, 3)
  assert.deepEqual(evaluated.value.files.map(file => file.format).sort(), ['glb', 'png', 'svg'])
  assert.ok(evaluated.imagePath.endsWith('flange.png'))
  for (const file of evaluated.value.files) {
    assert.ok((await fsp.stat(path.join(workspace, file.path))).size > 0)
  }
  // The temporary working directory is removed after the call.
  const leftovers = (await fsp.readdir(path.join(workspace, 'out'))).filter(name => name.startsWith('.sculta-tmp-'))
  assert.deepEqual(leftovers, [])

  // 2. Inspect invariants and lint.
  const inspected = await service.inspect({ exec, script, unit: 'mm', strict: true, scene: true, lint: true })
  assert.equal(inspected.value.partsTotal, 1)
  assert.equal(inspected.value.parts[0].watertight, true)
  assert.ok(inspected.value.lint !== undefined)
  assert.equal(typeof inspected.value.lint.clean, 'boolean')
  assert.ok(inspected.value.text.includes('WT=ok'))

  // 3. Render a PNG separately and check the bytes.
  const rendered = await service.render({
    exec,
    script,
    unit: 'mm',
    strict: true,
    scene: false,
    outputPath: 'preview.png',
    format: 'png',
    view: 'front',
    size: 128,
  })
  assert.equal(rendered.value.format, 'png')
  assert.equal(rendered.value.bytes, rendered.png.length)
  assert.deepEqual(pngSize(rendered.png), { width: 128, height: 128 })
  assert.ok(rendered.pngPath.endsWith('preview.png'))

  // 3b. Capture a preview without publishing a workspace file (the live feed path).
  const captured = await service.capturePreview({
    exec,
    script,
    unit: 'mm',
    view: 'front',
    size: 160,
  })
  assert.deepEqual(pngSize(captured.png), { width: 160, height: 160 })
  assert.equal(captured.summary.partsTotal, 1)
  assert.equal(captured.summary.parts[0].watertight, true)

  // 4. Export analytic STEP and a multi-part scene GLB.
  const exported = await service.writeModel({
    exec,
    script,
    unit: 'mm',
    strict: true,
    scene: false,
    outputPath: 'flange.step',
    format: 'step',
    source: 'script',
  })
  assert.equal(exported.value.format, 'step')
  assert.ok(exported.value.bytes > 1_000, `unexpected STEP size ${exported.value.bytes}`)
  const stepText = await fsp.readFile(path.join(workspace, 'out', 'flange.step'), 'utf8')
  assert.match(stepText, /ISO-10303-21/u)

  // 5. Sculta-Pipe reference loads and is cached.
  const spec = await service.spec({ exec, topic: '', dialect: 'pipe', gbnf: false })
  assert.match(spec.value.text, /Sculta-Pipe/u)
  const cached = await service.spec({ exec, topic: '', dialect: 'pipe', gbnf: false })
  assert.equal(cached.value.text, spec.value.text)

  // 6. Containment rejects a traversal before starting sculta.
  await assert.rejects(
    service.eval({ exec, script, unit: 'mm', strict: true, scene: false, exportPath: '../escape.glb' }),
    /escapes the output directory/u,
  )

  // 7. A strict invariant failure is reported as a sculta failure, not a crash.
  await assert.rejects(
    service.eval({
      exec,
      script: 'bad = box(1, 1, 1) | cut(box(1, 1, 1))',
      unit: 'm',
      strict: true,
      scene: false,
    }),
    (error) => /sculta eval failed/u.test(error.message) && /invariant violation|empty result/u.test(error.message),
  )

  // 8. The WASM runtime cannot import host files; the failure names the fix.
  const stl = path.join(workspace, 'dummy.stl')
  await fsp.writeFile(stl, 'solid dummy\nendsolid dummy\n')
  await assert.rejects(
    service.writeModel({
      exec,
      prepare: async ({ temp, guard }) => {
        const input = await guard.inputPath('dummy.stl', { extensions: ['stl'] })
        const name = await service.stageImport(temp, input)
        return buildImportScript({ inputName: name })
      },
      unit: 'mm',
      strict: true,
      scene: false,
      outputPath: 'imported.glb',
      format: 'glb',
      source: 'file',
    }),
    /filesystem import disabled|native sculta/u,
  )
})
