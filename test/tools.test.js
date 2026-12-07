/**
 * Tool-layer verification: activate the plugin with a fake Cordis context,
 * then execute the registered tools against a real forma runtime and check the
 * canonical values and the rendered content blocks.
 */

import assert from 'node:assert/strict'
import { promises as fsp } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { apply } from '../index.js'
import { normalizeConfig } from '../lib/config.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const pluginRoot = path.resolve(here, '..')

async function findRuntime() {
  const candidates = [
    process.env.DSH_FORMA_TEST_RUNTIME,
    path.resolve(pluginRoot, '..', 'forma-runtime', 'node_modules', 'forma-3d', 'bin', 'forma.mjs'),
    path.resolve(pluginRoot, 'node_modules', 'forma-3d', 'bin', 'forma.mjs'),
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
const skip = runtime === undefined && 'install forma-3d or set DSH_FORMA_TEST_RUNTIME'

function fakeContext() {
  const registered = []
  const ctx = {
    get: () => undefined,
    tools: {
      register(definition) {
        registered.push(definition)
        return () => {
          const index = registered.indexOf(definition)
          if (index >= 0) registered.splice(index, 1)
        }
      },
    },
    effect(callback) {
      return callback()
    },
  }
  return { ctx, registered }
}

test('all six tools register with schemas and descriptions', { skip }, async (t) => {
  const workspace = await fsp.mkdtemp(path.join(os.tmpdir(), 'dsh-forma-tools-'))
  t.after(() => fsp.rm(workspace, { recursive: true, force: true }))
  const { ctx, registered } = fakeContext()
  const dispose = apply(ctx, normalizeConfig({ runtime: 'node', nodeScript: runtime, workspaceRoot: workspace }))
  t.after(() => dispose?.())
  assert.deepEqual(
    registered.map(tool => tool.name).sort(),
    ['forma_eval', 'forma_export', 'forma_inspect', 'forma_mesh', 'forma_render', 'forma_spec'],
  )
  for (const tool of registered) {
    assert.equal(typeof tool.description, 'string')
    assert.ok(tool.description.length > 40, `${tool.name} needs a useful description`)
    assert.equal(tool.parameters.type, 'object')
    assert.equal(typeof tool.execute, 'function')
    assert.equal(typeof tool.output.render, 'function')
    assert.equal(tool.output.schema.type, 'object')
    // The registry validates raw JSON Schema: no per-property `required: true` may remain.
    assert.doesNotMatch(JSON.stringify(tool.parameters), /"required":true/u)
    assert.doesNotMatch(JSON.stringify(tool.output.schema), /"required":true/u)
    assert.ok(tool.parameters.required === undefined || Array.isArray(tool.parameters.required), `${tool.name} parameters need a required array`)
    assert.ok(Array.isArray(tool.output.schema.required), `${tool.name} output needs a required array`)
  }
})

test('tools return canonical values and render usable content', { skip }, async (t) => {
  const workspace = await fsp.mkdtemp(path.join(os.tmpdir(), 'dsh-forma-tools-'))
  t.after(() => fsp.rm(workspace, { recursive: true, force: true }))
  const { ctx, registered } = fakeContext()
  const dispose = apply(ctx, normalizeConfig({
    runtime: 'node',
    nodeScript: runtime,
    workspaceRoot: workspace,
    outputDir: 'out',
    timeoutMs: 120_000,
    renderTimeoutMs: 120_000,
  }))
  t.after(() => dispose?.())
  const exec = { signal: new AbortController().signal }
  const tool = name => registered.find(entry => entry.name === name)

  const evaluated = await tool('forma_eval').execute({
    script: 'units("mm")\npart = box(10, 10, 2, z0=0)',
    export: 'cube.glb',
    render: 'cube.png',
    view: 'iso',
    size: 128,
  }, exec)
  assert.equal(evaluated.ok, true)
  assert.equal(evaluated.partsTotal, 1)
  // The script's units("mm") overrides the configured default unit in the result.
  assert.equal(evaluated.unit, 'mm')
  assert.equal(evaluated.parts[0].watertight, true)
  assert.equal(evaluated.files.length, 2)
  assert.equal(evaluated.image, undefined, 'no attachment service is mounted, so no image reference')
  const evalContent = tool('forma_eval').output.render({}, evaluated)
  assert.equal(evalContent[0].type, 'text')
  assert.match(evalContent[0].text, /Forma eval OK/u)
  assert.match(evalContent[0].text, /Wrote out\/cube\.glb/u)

  const inspected = await tool('forma_inspect').execute({ script: 'part = box(1, 1, 1)' }, exec)
  assert.equal(inspected.parts[0].genus, 0)
  const inspectContent = tool('forma_inspect').output.render({}, inspected)
  assert.match(inspectContent[0].text, /watertight/u)

  const exported = await tool('forma_export').execute({ script: 'part = box(2, 3, 4)', path: 'box.stl' }, exec)
  assert.equal(exported.format, 'stl')
  assert.ok(exported.bytes > 80)
  assert.match(tool('forma_export').output.render({}, exported)[0].text, /exported out\/box\.stl/u)

  const rendered = await tool('forma_render').execute({ script: 'part = box(1, 2, 3)', path: 'box.svg', format: 'svg' }, exec)
  assert.equal(rendered.format, 'svg')
  assert.ok(rendered.bytes > 100)
  assert.match(tool('forma_render').output.render({}, rendered)[0].text, /SVG blueprint/u)

  const spec = await tool('forma_spec').execute({}, exec)
  assert.match(spec.text, /Forma-Pipe/u)
  assert.match(tool('forma_spec').output.render({}, spec)[0].text, /reference/u)

  // Source validation is a tool-level error with a clear message.
  await assert.rejects(
    tool('forma_inspect').execute({ script: 'a = box(1,1,1)', input: 'part.stl' }, exec),
    /either "script" or "input", not both/u,
  )
  await assert.rejects(tool('forma_export').execute({ script: 'a = box(1,1,1)', path: 'x.glb', format: 'obj' }, exec), /does not match format/u)
  await assert.rejects(tool('forma_render').execute({ script: 'a = box(1,1,1)', path: 'x.svg', format: 'png' }, exec), /does not match format/u)
  await assert.rejects(tool('forma_render').execute({ script: 'a = box(1,1,1)', path: 'x.png', size: 16 }, exec), /at least 64/u)
  await assert.rejects(tool('forma_mesh').execute({ input: 'missing.stl', output: 'x.glb' }, exec), /does not exist/u)
})
