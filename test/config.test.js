import assert from 'node:assert/strict'
import test from 'node:test'
import { DEFAULT_CONFIG, SPEC_TOPICS, normalizeConfig } from '../lib/config.js'
import { ConfigError } from '../lib/errors.js'

test('defaults are applied and frozen', () => {
  const config = normalizeConfig(undefined)
  assert.equal(config.runtime, 'auto')
  assert.equal(config.transport, 'cli')
  assert.equal(config.outputDir, 'sculta-output')
  assert.equal(config.defaultUnit, 'm')
  assert.equal(config.npxPackage, 'sculta-3d@0.4.6')
  assert.ok(SPEC_TOPICS.includes('normals'), 'Sculta spec topics include normals')
  assert.equal(config.timeoutMs, 30_000)
  assert.equal(config.renderTimeoutMs, 60_000)
  assert.equal(config.maxParts, 64)
  assert.ok(Object.isFrozen(config))
  assert.deepEqual({ ...config }, { ...DEFAULT_CONFIG })
})

test('valid overrides are accepted and normalized', () => {
  const config = normalizeConfig({
    runtime: 'node',
    nodeScript: ' C:/repo/sculta/node_modules/sculta-3d/bin/sculta.mjs ',
    outputDir: './out',
    allowedInputDirs: ['inputs', 'assets/models'],
    env: { BLENDER_BIN: 'C:/Program Files/Blender/blender.exe' },
    timeoutMs: 5_000,
    defaultUnit: 'mm',
    keepTemp: true,
  })
  assert.equal(config.nodeScript, 'C:/repo/sculta/node_modules/sculta-3d/bin/sculta.mjs')
  assert.equal(config.outputDir, 'out')
  assert.deepEqual(config.allowedInputDirs, ['inputs', 'assets/models'])
  assert.equal(config.env.BLENDER_BIN, 'C:/Program Files/Blender/blender.exe')
  assert.equal(config.timeoutMs, 5_000)
  assert.equal(config.defaultUnit, 'mm')
  assert.equal(config.keepTemp, true)
})

test('unknown keys are rejected with the key name', () => {
  assert.throws(
    () => normalizeConfig({ outputDirr: 'out' }),
    (error) => error instanceof ConfigError && /unknown key "outputDirr"/u.test(error.message),
  )
})

test('invalid enums and ranges are rejected', () => {
  assert.throws(() => normalizeConfig({ runtime: 'docker' }), /"runtime" must be one of/u)
  assert.throws(() => normalizeConfig({ transport: 'http' }), /"transport" must be one of/u)
  assert.throws(() => normalizeConfig({ defaultUnit: 'mi' }), /"defaultUnit" must be one of/u)
  assert.throws(() => normalizeConfig({ timeoutMs: 10 }), /between 1000 and 600000/u)
  assert.throws(() => normalizeConfig({ maxRenderSize: 100_000 }), /between 64 and 8192/u)
  assert.throws(() => normalizeConfig({ allowNetwork: 'yes' }), /"allowNetwork" must be true or false/u)
  assert.throws(() => normalizeConfig({ env: { 'BAD NAME': 'x' } }), /not a valid environment variable name/u)
  assert.throws(() => normalizeConfig([]), /must be a JSON object/u)
})

test('empty required strings are rejected but optional paths may be empty', () => {
  assert.throws(() => normalizeConfig({ npxPackage: '   ' }), /"npxPackage" must not be empty/u)
  assert.equal(normalizeConfig({ binaryPath: '' }).binaryPath, '')
})
