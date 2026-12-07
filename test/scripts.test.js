import assert from 'node:assert/strict'
import test from 'node:test'
import { ScultaError, failureHint, formatFailure } from '../lib/errors.js'
import {
  buildImportScript,
  evalArgs,
  meshFormat,
  meshOperations,
  normalizePipeline,
  quote,
  specArgs,
} from '../lib/scripts.js'
import {
  parseCompactObservation,
  parseLintText,
  parseObservation,
  pngSize,
  summarizeObservation,
} from '../lib/sculta.js'

test('quote escapes backslashes, quotes, and newlines', () => {
  assert.equal(quote('part.glb'), '"part.glb"')
  assert.equal(quote('C:\\models\\a"b.glb'), '"C:\\\\models\\\\a\\"b.glb"')
  assert.equal(quote('a\nb'), '"a\\nb"')
  assert.throws(() => quote('a\u0000b'), /must not contain NUL/u)
})

test('normalizePipeline accepts only pipe operations', () => {
  assert.equal(normalizePipeline(''), '')
  assert.equal(normalizePipeline('  | bevel(vertical, 0.2)  \n | shell(0.1) '), '| bevel(vertical, 0.2)\n| shell(0.1)')
  assert.throws(() => normalizePipeline('del("x")'), /must contain only operations/u)
  assert.throws(() => normalizePipeline('| shell(0.1)\npart2 = box(1,1,1)'), /must contain only operations/u)
})

test('meshOperations preserves the documented order', () => {
  const ops = meshOperations({
    decimate: 0.5,
    remesh: 0.2,
    scale: [2, 2, 2],
    rotate: [0, 0, 90],
    translate: [1, 2, 3],
    pipeline: '| bevel(vertical, 0.1)',
  })
  assert.deepEqual(ops, [
    '| decimate(ratio=0.5)',
    '| remesh(voxel_size=0.2)',
    '| scale(2, 2, 2)',
    '| rot(0, 0, 90)',
    '| move(1, 2, 3)',
    '| bevel(vertical, 0.1)',
  ])
  assert.throws(() => meshOperations({ scale: [1, 2] }), /scale must be \[x, y, z\]/u)
  assert.throws(() => meshOperations({ decimate: Number.NaN }), /decimate must be a finite number/u)
})

test('buildImportScript produces one part and keeps operations indented', () => {
  const script = buildImportScript({
    inputName: 'input-abc123.stl',
    operations: ['| decimate(ratio=0.5)', '| move(0, 0, 10)\n| rot(0, 0, 45)'],
  })
  assert.equal(script, 'part = load("input-abc123.stl")\n  | decimate(ratio=0.5)\n  | move(0, 0, 10)\n  | rot(0, 0, 45)\n')
  assert.throws(() => buildImportScript({ inputName: '' }), /requires an input file name/u)
})

test('meshFormat infers, normalizes stp, and rejects mismatches', () => {
  assert.equal(meshFormat(undefined, 'a.glb'), 'glb')
  assert.equal(meshFormat(undefined, 'a.STEP'), 'step')
  assert.equal(meshFormat('stp', 'a.stp'), 'step')
  assert.throws(() => meshFormat('obj', 'a.glb'), /does not match format/u)
  assert.throws(() => meshFormat(undefined, 'a.png'), /must be one of/u)
  assert.throws(() => meshFormat(undefined, 'a'), /cannot infer/u)
})

test('evalArgs places flags before the script file', () => {
  const args = evalArgs({
    strict: true,
    unit: 'mm',
    scene: true,
    critique: true,
    out: 'out.glb',
    render: 'preview.png',
    draw: 'drawing.svg',
    size: 512,
    view: 'iso',
    file: 'script.sculta',
  })
  assert.deepEqual(args, [
    'eval', '--strict', '--json', '--unit', 'mm', '--scene', '--critique',
    '--out', 'out.glb', '--render', 'preview.png', '--draw', 'drawing.svg',
    '--size', '512', '--view', 'iso', 'script.sculta',
  ])
  assert.deepEqual(evalArgs({ strict: false, unit: 'm', file: 's.sculta' }), [
    'eval', '--no-strict', '--json', '--unit', 'm', 's.sculta',
  ])
})

test('specArgs supports topics, dialects, and GBNF', () => {
  assert.deepEqual(specArgs({ dialect: 'pipe' }), ['spec', '--dialect', 'pipe'])
  assert.deepEqual(specArgs({ topic: 'normals', dialect: 'compact', gbnf: true }), [
    'spec', '--dialect', 'compact', '--topic', 'normals', '--gbnf',
  ])
})

test('parseObservation finds the JSON line among other output', () => {
  const observation = { ok: true, parts: {} }
  assert.deepEqual(parseObservation(`warning line\n${JSON.stringify(observation)}\n`), observation)
  assert.deepEqual(parseObservation(JSON.stringify(observation)), observation)
  assert.equal(parseObservation('no json here'), undefined)
})

test('parseCompactObservation reads parts, tags, unit, and warnings', () => {
  const text = [
    'OK [17.75ms] parts=1 unit=mm',
    '- base: V=8 F=6 WT=ok NM=0 B=0 g=0 vol=400.000 bbox=[-10.00,-5.00,0.00]..[10.00,5.00,2.00] size=[20.00,10.00,2.00]',
    '  tags: back(1) bottom(1) front(1) left(1) right(1) top(1)',
    'WARN: segment count clamped',
    'diff: +base (vol=400.000)',
  ].join('\n')
  const parsed = parseCompactObservation(text)
  assert.equal(parsed.elapsedMs, 17.75)
  assert.equal(parsed.unit, 'mm')
  assert.equal(parsed.partsTotal, 1)
  assert.equal(parsed.parts[0].name, 'base')
  assert.equal(parsed.parts[0].watertight, true)
  assert.equal(parsed.parts[0].volume, 400)
  assert.deepEqual(parsed.parts[0].size, [20, 10, 2])
  assert.deepEqual(parsed.parts[0].tags, { back: 1, bottom: 1, front: 1, left: 1, right: 1, top: 1 })
  assert.equal(parsed.warnings.length, 1)
  assert.equal(parsed.diff, '+base (vol=400.000)')
})

test('summarizeObservation bounds parts and rounds numbers', () => {
  const observation = {
    ok: true,
    elapsed_ms: 5,
    parts: {
      a: {
        verts: 8, faces: 6, tris: 12, watertight: true, non_manifold_edges: 0, boundary_edges: 0,
        euler: 2, genus: 0, volume: 1.23456789, surface_area: 6, bbox_min: [0, -1e-15, 0], bbox_max: [1, 1, 1],
        size: [1, 1, 1], tags: { top: 1 },
      },
      b: { verts: 1, faces: 1 },
    },
    text: 'OK',
  }
  const summary = summarizeObservation(observation, { maxParts: 1 })
  assert.equal(summary.partsTotal, 2)
  assert.equal(summary.parts.length, 1)
  assert.equal(summary.parts[0].volume, 1.234568)
  assert.equal(Object.is(summary.parts[0].bboxMin[1], -0), false, 'negative zero cannot cross the lossless JSON boundary')
  assert.deepEqual(summary.parts[0].tags, { top: 1 })
  assert.equal(summary.parts[0].name, 'a')
})

test('parseLintText reads findings and contacts', () => {
  const text = [
    'LINT: 1 finding(s)',
    '- [WARN|PART_INTERSECTION] a<->b: parts volumetrically interpenetrate',
    'contacts: a<->b=INTERSECTING',
  ].join('\n')
  const lint = parseLintText(text)
  assert.equal(lint.clean, false)
  assert.deepEqual(lint.findings[0], {
    severity: 'warn',
    code: 'PART_INTERSECTION',
    part: 'a<->b',
    message: 'parts volumetrically interpenetrate',
  })
  assert.deepEqual(lint.contacts, [{ a: 'a', b: 'b', kind: 'INTERSECTING' }])
  assert.equal(parseLintText('OK lint: 0 findings').clean, true)
})

test('pngSize reads the IHDR dimensions', () => {
  const header = Buffer.alloc(24)
  header.writeUInt32BE(0x89504e47, 0)
  header.writeUInt32BE(256, 16)
  header.writeUInt32BE(128, 20)
  assert.deepEqual(pngSize(header), { width: 256, height: 128 })
  assert.equal(pngSize(Buffer.from('not a png')), undefined)
})

test('ScultaError carries a stable code', () => {
  const error = new ScultaError('boom', { code: 'TIMEOUT', exitCode: 3 })
  assert.equal(error.name, 'ScultaError')
  assert.equal(error.code, 'TIMEOUT')
  assert.equal(error.exitCode, 3)
})

test('formatFailure names the exit code and the fix for known failure classes', () => {
  const importFailure = formatFailure('eval', {
    exitCode: 3,
    stderr: 'ERR: filesystem import disabled in sandboxed mode',
    runtime: 'npx sculta-3d',
  })
  assert.match(importFailure, /sculta eval failed \(exit 3, strict invariant check\)/u)
  assert.match(importFailure, /sandboxed mode\. The WASM sculta runtime/u)
  assert.match(importFailure, /native sculta binary/u)
  assert.match(failureHint('non-manifold edge'), /strict=false/u)
  assert.equal(failureHint('something unexpected'), '')
})
