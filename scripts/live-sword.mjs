#!/usr/bin/env node
/**
 * Live-preview smoke workflow.
 *
 * Activates the real plugin with a throwaway workspace, then builds a simple
 * sword step by step through the actual `sculta_eval` tool. After each step the
 * hidden live-preview feed is read from disk, so this verifies the same state
 * the DSH "Sculta live" panel polls.
 *
 *   node scripts/live-sword.mjs
 *   node scripts/live-sword.mjs --keep
 *
 * In DSH, open the panel with the "3D live" button in the conversation header
 * (or the Sidebar guide entry "Sculta live preview") and run the same stages.
 */

import assert from 'node:assert/strict'
import { promises as fsp } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { apply } from '../index.js'
import { normalizeConfig } from '../lib/config.js'
import { liveImagePath, liveStatePath } from '../lib/live.js'

const pluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const keep = process.argv.includes('--keep')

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

function fakeContext() {
  const registered = []
  return {
    ctx: {
      get: () => undefined,
      tools: { register(definition) { registered.push(definition); return () => {} } },
      effect: callback => callback(),
      on: () => () => {},
    },
    registered,
  }
}

async function waitFor(check, timeoutMs = 20_000) {
  const started = Date.now()
  for (;;) {
    const value = await check()
    if (value !== undefined && value !== false) return value
    if (Date.now() - started > timeoutMs) throw new Error('timed out waiting for the live preview')
    await new Promise(resolve => setTimeout(resolve, 40))
  }
}

const runtime = await findRuntime()
if (runtime === undefined) {
  console.error('No sculta-3d runtime found. Install sculta-3d or set DSH_SCULTA_TEST_RUNTIME.')
  process.exit(2)
}

const workspace = await fsp.mkdtemp(path.join(os.tmpdir(), 'dsh-forma-live-sword-'))
const { ctx, registered } = fakeContext()
const dispose = apply(ctx, normalizeConfig({
  runtime: 'node',
  nodeScript: runtime,
  workspaceRoot: workspace,
  outputDir: 'sword-output',
  livePreview: true,
  livePreviewDebounceMs: 50,
  livePreviewMinIntervalMs: 100,
  livePreviewSize: 512,
  livePreviewView: 'iso',
  timeoutMs: 120_000,
  renderTimeoutMs: 120_000,
}))
const sessionId = 'live-sword-demo'
const exec = { agent: { session: { id: sessionId } }, signal: new AbortController().signal }
const evaluate = registered.find(tool => tool.name === 'sculta_eval')
assert.ok(evaluate !== undefined, 'sculta_eval did not register')

const stages = [
  ['blade', 'units("mm")\nblade = box(30, 6, 600, z0=0) | bevel(vertical, 2, segs=1)'],
  ['crossguard', 'units("mm")\nblade = box(30, 6, 600, z0=0) | bevel(vertical, 2, segs=1)\nguard = box(160, 20, 20, z0=600) | bevel(vertical, 2, segs=1)'],
  ['grip', 'units("mm")\nblade = box(30, 6, 600, z0=0) | bevel(vertical, 2, segs=1)\nguard = box(160, 20, 20, z0=600) | bevel(vertical, 2, segs=1)\ngrip = cyl(12, 120, segs=24, z0=620)'],
  ['pommel', 'units("mm")\nblade = box(30, 6, 600, z0=0) | bevel(vertical, 2, segs=1)\nguard = box(160, 20, 20, z0=600) | bevel(vertical, 2, segs=1)\ngrip = cyl(12, 120, segs=24, z0=620)\npommel = sphere(24) | move(0, 0, 758)'],
]

const readState = async () => {
  try {
    return JSON.parse(await fsp.readFile(path.join(workspace, liveStatePath(sessionId)), 'utf8'))
  } catch {
    return undefined
  }
}

try {
  console.log(`Sculta live workflow in ${workspace}`)
  for (const [index, [name, script]] of stages.entries()) {
    const revision = index + 1
    await evaluate.execute({ script, unit: 'mm' }, exec)
    const state = await waitFor(async () => {
      const current = await readState()
      return current?.status === 'ok' && current.imageRevision === revision ? current : undefined
    })
    const size = state.bounds?.size?.map(value => Math.round(value)) ?? ['?', '?', '?']
    console.log(
      `step ${revision} ${name.padEnd(10)} · ${state.partCount} part(s) · ` +
        `${size.join(' × ')} ${state.unit} · image ${state.imageRevision} · ` +
        `${path.basename(liveImagePath(sessionId))}`,
    )
  }
  const finalState = await readState()
  console.log(`\nFinal feed: ${finalState.status}, revision ${finalState.revision}, ${finalState.partCount} parts`)
  console.log(`Preview: ${path.join(workspace, liveImagePath(sessionId))}`)
  console.log('In DSH, open “Sculta live” from the conversation header to watch the same feed update.')
  if (!keep) await fsp.rm(workspace, { recursive: true, force: true })
  else console.log('Kept workspace (--keep).')
} catch (error) {
  console.error(`Live workflow failed: ${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
} finally {
  await dispose()
}
