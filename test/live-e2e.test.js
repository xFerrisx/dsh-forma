/**
 * End-to-end live-preview test: activate the plugin with a fake Context, drive
 * several real sculta_eval steps, and verify that the hidden session feed gains
 * revisions and keeps the last valid image after a rollback.
 */

import assert from 'node:assert/strict'
import { promises as fsp } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { apply } from '../index.js'
import { normalizeConfig } from '../lib/config.js'
import { liveImagePath, liveStatePath } from '../lib/live.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const pluginRoot = path.resolve(here, '..')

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
const skip = runtime === undefined && 'install sculta-3d or set DSH_SCULTA_TEST_RUNTIME'

function fakeContext() {
  const registered = []
  const ctx = {
    get: () => undefined,
    tools: {
      register(definition) {
        registered.push(definition)
        return () => {}
      },
    },
    effect(callback) {
      return callback()
    },
    on() {
      return () => {}
    },
  }
  return { ctx, registered }
}

async function waitFor(check, timeoutMs = 20_000) {
  const started = Date.now()
  for (;;) {
    const value = await check()
    if (value !== undefined && value !== false) return value
    if (Date.now() - started > timeoutMs) throw new Error('timed out waiting for the live preview')
    await new Promise(resolve => setTimeout(resolve, 50))
  }
}

test('a multi-step sword build updates the live feed and survives a rollback', { skip }, async (t) => {
  const workspace = await fsp.mkdtemp(path.join(os.tmpdir(), 'dsh-forma-live-e2e-'))
  const { ctx, registered } = fakeContext()
  const config = normalizeConfig({
    runtime: 'node',
    nodeScript: runtime,
    workspaceRoot: workspace,
    outputDir: 'out',
    livePreview: true,
    livePreviewDebounceMs: 10,
    livePreviewMinIntervalMs: 0,
    livePreviewSize: 128,
    livePreviewView: 'front',
    timeoutMs: 120_000,
    renderTimeoutMs: 120_000,
  })
  const dispose = apply(ctx, config)
  t.after(async () => {
    await dispose?.()
    await fsp.rm(workspace, { recursive: true, force: true })
  })
  const sessionId = 'live-e2e'
  const exec = { agent: { session: { id: sessionId } }, signal: new AbortController().signal }
  const evaluate = registered.find(tool => tool.name === 'sculta_eval')

  const stateAt = async () => {
    try {
      return JSON.parse(await fsp.readFile(path.join(workspace, liveStatePath(sessionId)), 'utf8'))
    } catch {
      return undefined
    }
  }

  // Step 1: blade only.
  await evaluate.execute({
    script: 'units("mm")\nblade = box(20, 4, 100, z0=0)',
  }, exec)
  const first = await waitFor(async () => {
    const state = await stateAt()
    return state?.status === 'ok' && state.imageRevision === 1 ? state : undefined
  })
  assert.equal(first.partCount, 1)
  assert.deepEqual(first.bounds.size, [20, 4, 100])
  assert.equal(first.unit, 'mm')
  const image = await fsp.readFile(path.join(workspace, liveImagePath(sessionId)))
  assert.deepEqual([...image.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

  // Step 2: add the crossguard; the panel should move to revision 2 with both parts.
  await evaluate.execute({
    script: 'units("mm")\nblade = box(20, 4, 100, z0=0)\nguard = box(60, 8, 6, z0=100)',
  }, exec)
  const second = await waitFor(async () => {
    const state = await stateAt()
    return state?.status === 'ok' && state.imageRevision === 2 ? state : undefined
  })
  assert.equal(second.revision, 2)
  assert.equal(second.partCount, 2)
  assert.deepEqual(second.bounds.size, [60, 8, 106])

  // A failed boolean keeps the last valid image and reports the rollback.
  const beforeFailure = await fsp.readFile(path.join(workspace, liveImagePath(sessionId)))
  await assert.rejects(evaluate.execute({
    script: 'bad = box(1, 1, 1) | cut(box(1, 1, 1))',
  }, exec), /sculta eval failed/u)
  const failed = await waitFor(async () => {
    const state = await stateAt()
    return state?.status === 'error' ? state : undefined
  })
  assert.equal(failed.error.rolledBack, true)
  assert.match(failed.error.message, /empty result|invariant violation/u)
  assert.deepEqual(await fsp.readFile(path.join(workspace, liveImagePath(sessionId))), beforeFailure)

  // Disposal removes the session's hidden feed.
  await dispose()
  await waitFor(async () => {
    try {
      await fsp.stat(path.join(workspace, liveStatePath(sessionId)))
      return undefined
    } catch {
      return true
    }
  })
})
