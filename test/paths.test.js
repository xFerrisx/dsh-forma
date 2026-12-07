import assert from 'node:assert/strict'
import { promises as fsp } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { PathGuard, createGuard, isInside } from '../lib/paths.js'

async function workspace() {
  return await fsp.mkdtemp(path.join(os.tmpdir(), 'dsh-forma-paths-'))
}

test('isInside accepts the root and descendants and rejects siblings', () => {
  const root = path.resolve('/work')
  assert.equal(isInside(root, path.join(root, 'a')), true)
  assert.equal(isInside(root, root), true)
  assert.equal(isInside(root, path.resolve('/work2')), false)
  assert.equal(isInside(root, path.resolve('/')), false)
})

test('outputPath resolves inside the output directory and creates parents', async (t) => {
  const root = await workspace()
  t.after(() => fsp.rm(root, { recursive: true, force: true }))
  const guard = await createGuard({ workspaceRoot: root, outputDir: 'sculta-output' })
  const target = await guard.outputPath('parts/bracket.glb', { extensions: ['glb'] })
  assert.equal(target.relative, 'sculta-output/parts/bracket.glb')
  assert.equal(path.dirname(target.absolute), path.join(root, 'sculta-output', 'parts'))
  assert.equal((await fsp.stat(path.dirname(target.absolute))).isDirectory(), true)
})

test('outputPath rejects traversal, absolute escapes, and wrong extensions', async (t) => {
  const root = await workspace()
  t.after(() => fsp.rm(root, { recursive: true, force: true }))
  const guard = await createGuard({ workspaceRoot: root, outputDir: 'sculta-output' })
  await assert.rejects(guard.outputPath('../escape.glb'), /escapes the output directory/u)
  await assert.rejects(guard.outputPath(path.resolve(root, 'outside.glb')), /escapes the output directory/u)
  await assert.rejects(guard.outputPath('model.exe', { extensions: ['glb'] }), /must end in \.glb/u)
  await assert.rejects(guard.outputPath(''), /non-empty path/u)
})

test('an output directory outside the workspace is rejected', async (t) => {
  const root = await workspace()
  t.after(() => fsp.rm(root, { recursive: true, force: true }))
  await assert.rejects(
    createGuard({ workspaceRoot: root, outputDir: path.resolve(root, '..', 'elsewhere') }),
    /outside the workspace/u,
  )
})

test('inputPath requires a regular file inside the workspace', async (t) => {
  const root = await workspace()
  t.after(() => fsp.rm(root, { recursive: true, force: true }))
  await fsp.writeFile(path.join(root, 'part.stl'), 'solid part')
  const guard = await createGuard({ workspaceRoot: root, outputDir: 'out' })
  const input = await guard.inputPath('part.stl', { extensions: ['stl'] })
  assert.equal(input.relative, 'part.stl')
  assert.equal(input.bytes, 10)
  await assert.rejects(guard.inputPath('../part.stl'), /outside the workspace/u)
  await assert.rejects(guard.inputPath('missing.stl'), /does not exist/u)
  await assert.rejects(guard.inputPath('part.stl', { extensions: ['glb'] }), /must end in \.glb/u)
})

test('allowedInputDirs extend reads but stay inside the workspace', async (t) => {
  const root = await workspace()
  t.after(() => fsp.rm(root, { recursive: true, force: true }))
  await fsp.mkdir(path.join(root, 'models'))
  await fsp.writeFile(path.join(root, 'models', 'a.obj'), 'v 0 0 0')
  const guard = await createGuard({ workspaceRoot: root, outputDir: 'out', allowedInputDirs: ['models'] })
  const input = await guard.inputPath('models/a.obj', { extensions: ['obj'] })
  assert.equal(input.relative, 'models/a.obj')
  await assert.rejects(
    createGuard({ workspaceRoot: root, outputDir: 'out', allowedInputDirs: ['../outside'] }),
    /outside the workspace/u,
  )
})

test('a symlink pointing outside the workspace is rejected', async (t) => {
  const root = await workspace()
  const outside = await workspace()
  t.after(() => fsp.rm(root, { recursive: true, force: true }))
  t.after(() => fsp.rm(outside, { recursive: true, force: true }))
  const link = path.join(root, 'link.glb')
  try {
    await fsp.symlink(path.join(outside, 'secret.glb'), link)
  } catch (error) {
    t.skip(`symlinks unavailable: ${error.code}`)
    return
  }
  await fsp.writeFile(path.join(outside, 'secret.glb'), 'secret')
  const guard = await createGuard({ workspaceRoot: root, outputDir: 'out' })
  await assert.rejects(guard.outputPath('link.glb'), /symbolic link|escapes/u)
})

test('publish moves a finished file and enforces the size limit', async (t) => {
  const root = await workspace()
  t.after(() => fsp.rm(root, { recursive: true, force: true }))
  const guard = new PathGuard({ workspaceRoot: root, outputDir: 'out', maxOutputFileBytes: 8 })
  await guard.init()
  const temp = await guard.createTempDir()
  const destination = await guard.outputPath('done.glb', { extensions: ['glb'] })
  const source = path.join(temp, 'done.glb')
  await fsp.writeFile(source, '12345678')
  const published = await guard.publish(source, destination)
  assert.equal(published.bytes, 8)
  assert.equal(await fsp.readFile(destination.absolute, 'utf8'), '12345678')

  const tooLarge = path.join(temp, 'big.glb')
  await fsp.writeFile(tooLarge, '123456789')
  await assert.rejects(guard.publish(tooLarge, destination), /above the 8-byte publish limit/u)
  await assert.rejects(guard.publish(path.join(temp, 'missing.glb'), destination), /did not produce/u)
})
