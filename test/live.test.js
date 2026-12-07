import assert from 'node:assert/strict'
import { promises as fsp } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { normalizeConfig } from '../lib/config.js'
import { LivePreviewManager, liveImagePath, liveStatePath } from '../lib/live.js'

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
)

const PARTS = [
  {
    name: 'blade',
    verts: 25,
    faces: 40,
    tris: 40,
    watertight: true,
    nonManifoldEdges: 0,
    genus: 0,
    bboxMin: [-3, -1, 0],
    bboxMax: [3, 1, 40],
    size: [6, 2, 40],
  },
  {
    name: 'guard',
    verts: 9,
    faces: 12,
    tris: 12,
    watertight: true,
    nonManifoldEdges: 0,
    genus: 0,
    bboxMin: [-20, -2, 40],
    bboxMax: [20, 2, 44],
    size: [40, 4, 4],
  },
]

function fakeService(root) {
  return {
    calls: 0,
    async workspaceRoot() {
      return root
    },
    async capturePreview(options) {
      this.calls += 1
      return {
        png: PNG,
        summary: { parts: PARTS, partsTotal: PARTS.length },
        runtime: 'fake',
        transport: 'cli',
      }
    },
    disposed: false,
  }
}

const EXEC = { agent: { session: { id: 'session/live test' } } }

async function stateAt(root, sessionId) {
  try {
    return JSON.parse(await fsp.readFile(path.join(root, liveStatePath(sessionId)), 'utf8'))
  } catch {
    return undefined
  }
}

async function waitFor(check, timeoutMs = 5_000) {
  const started = Date.now()
  for (;;) {
    const value = await check()
    if (value !== undefined && value !== false) return value
    if (Date.now() - started > timeoutMs) throw new Error('timed out waiting for the live preview state')
    await new Promise(resolve => setTimeout(resolve, 25))
  }
}

async function workspace(t) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'dsh-forma-live-'))
  t.after(() => fsp.rm(root, { recursive: true, force: true }))
  return root
}

test('live preview debounces steps and writes image, state, and bounds', async (t) => {
  const root = await workspace(t)
  const service = fakeService(root)
  const config = normalizeConfig({
    workspaceRoot: root,
    livePreviewDebounceMs: 15,
    livePreviewMinIntervalMs: 0,
    livePreviewSize: 128,
    livePreviewView: 'front',
  })
  const live = new LivePreviewManager({ config, service })
  t.after(() => live.dispose())

  await live.update({
    exec: EXEC,
    tool: 'sculta_eval',
    source: { script: 'part = box(6, 2, 40)' },
    value: { parts: PARTS },
    unit: 'mm',
  })
  await live.update({
    exec: EXEC,
    tool: 'sculta_eval',
    source: { script: 'part = box(6, 2, 40) | cut(cyl(1, 3))' },
    value: { parts: PARTS },
    unit: 'mm',
  })

  const state = await waitFor(async () => {
    const current = await stateAt(root, 'session/live test')
    return current?.status === 'ok' && current.imageRevision === 2 ? current : undefined
  })
  assert.equal(service.calls, 1, 'two quick updates coalesce into one render')
  assert.equal(state.revision, 2)
  assert.equal(state.partCount, 2)
  assert.deepEqual(state.bounds.size, [40, 4, 44])
  assert.equal(state.unit, 'mm')
  assert.equal(state.error, null)
  assert.equal(state.label.startsWith('Eval - '), true)
  assert.deepEqual(await fsp.readFile(path.join(root, liveImagePath('session/live test'))), PNG)
})

test('a failed step keeps the last valid image and records rollback', async (t) => {
  const root = await workspace(t)
  const service = fakeService(root)
  const live = new LivePreviewManager({
    config: normalizeConfig({ workspaceRoot: root, livePreviewDebounceMs: 5, livePreviewMinIntervalMs: 0 }),
    service,
  })
  t.after(() => live.dispose())

  await live.update({
    exec: EXEC,
    tool: 'sculta_eval',
    source: { script: 'part = box(6, 2, 40)' },
    value: { parts: PARTS },
    unit: 'mm',
  })
  await waitFor(async () => {
    const current = await stateAt(root, 'session/live test')
    return current?.status === 'ok' ? current : undefined
  })
  const before = await fsp.readFile(path.join(root, liveImagePath('session/live test')))

  await live.fail({ exec: EXEC, tool: 'sculta_eval', error: new Error('invariant violation: empty result') })
  const failed = await waitFor(async () => {
    const current = await stateAt(root, 'session/live test')
    return current?.status === 'error' ? current : undefined
  })
  assert.equal(failed.error.rolledBack, true)
  assert.match(failed.error.message, /empty result/u)
  assert.equal(failed.imageRevision, 1, 'the last valid image revision is retained')
  assert.deepEqual(await fsp.readFile(path.join(root, liveImagePath('session/live test'))), before)
})

test('cleanup removes the session feed and a disabled manager writes nothing', async (t) => {
  const root = await workspace(t)
  const service = fakeService(root)
  const live = new LivePreviewManager({
    config: normalizeConfig({ workspaceRoot: root, livePreviewDebounceMs: 5, livePreviewMinIntervalMs: 0 }),
    service,
  })
  await live.update({
    exec: EXEC,
    tool: 'sculta_eval',
    source: { script: 'part = box(1, 1, 1)' },
    value: { parts: PARTS },
    unit: 'mm',
  })
  await waitFor(async () => (await stateAt(root, 'session/live test'))?.status === 'ok')
  await live.cleanup('session/live test')
  await assert.rejects(fsp.stat(path.join(root, liveStatePath('session/live test'))), /ENOENT/u)
  await live.dispose()

  const off = new LivePreviewManager({
    config: normalizeConfig({ workspaceRoot: root, livePreview: false }),
    service: fakeService(root),
  })
  await off.update({
    exec: EXEC,
    tool: 'sculta_eval',
    source: { script: 'part = box(1, 1, 1)' },
    value: { parts: PARTS },
    unit: 'mm',
  })
  await new Promise(resolve => setTimeout(resolve, 50))
  assert.equal(await stateAt(root, 'session/live test'), undefined)
  await off.dispose()
})
