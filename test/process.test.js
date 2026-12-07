import assert from 'node:assert/strict'
import { promises as fsp } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { normalizeConfig } from '../lib/config.js'
import {
  childEnvironment,
  findNpxCli,
  resolveCliLauncher,
  resolveMcpLauncher,
} from '../lib/process.js'

async function tempdir(t) {
  const directory = await fsp.mkdtemp(path.join(os.tmpdir(), 'dsh-forma-process-'))
  t.after(() => fsp.rm(directory, { recursive: true, force: true }))
  return directory
}

test('binaryPath selects the native launcher', async (t) => {
  const directory = await tempdir(t)
  const binary = path.join(directory, process.platform === 'win32' ? 'sculta.exe' : 'sculta')
  await fsp.writeFile(binary, 'stub')
  const launcher = resolveCliLauncher(normalizeConfig({ binaryPath: binary }), directory)
  assert.equal(launcher.kind, 'binary')
  assert.equal(launcher.command, binary)
  assert.deepEqual(launcher.args, [])
  assert.match(launcher.label, /^binary /u)
})

test('nodeScript selects the node launcher', async (t) => {
  const directory = await tempdir(t)
  const script = path.join(directory, 'sculta.mjs')
  await fsp.writeFile(script, 'console.log("stub")')
  const launcher = resolveCliLauncher(normalizeConfig({ runtime: 'node', nodeScript: script }), directory)
  assert.equal(launcher.kind, 'node')
  assert.equal(launcher.args[0], script)
  assert.ok(launcher.command.length > 0)
})

test('a missing explicit runtime path fails with the path', async (t) => {
  const directory = await tempdir(t)
  await assert.rejects(
    async () => resolveCliLauncher(normalizeConfig({ binaryPath: path.join(directory, 'missing.exe') }), directory),
    /binaryPath .* does not exist/u,
  )
  await assert.rejects(
    async () => resolveCliLauncher(normalizeConfig({ runtime: 'node' }), directory),
    /no sculta runtime is available/u,
  )
})

test('a binary runtime finds its sculta-mcp sibling', async (t) => {
  const directory = await tempdir(t)
  const binary = path.join(directory, process.platform === 'win32' ? 'sculta.exe' : 'sculta')
  const mcp = path.join(directory, process.platform === 'win32' ? 'sculta-mcp.exe' : 'sculta-mcp')
  await fsp.writeFile(binary, 'stub')
  await fsp.writeFile(mcp, 'stub')
  const config = normalizeConfig({ binaryPath: binary })
  const cli = resolveCliLauncher(config, directory)
  const server = resolveMcpLauncher(config, directory, cli)
  assert.equal(server.kind, 'binary')
  assert.equal(server.command, mcp)
})

test('mcpCommand accepts a script or an executable', async (t) => {
  const directory = await tempdir(t)
  const script = path.join(directory, 'sculta-mcp.mjs')
  await fsp.writeFile(script, 'console.log("stub")')
  const fromScript = resolveMcpLauncher(normalizeConfig({ mcpCommand: script }), directory, undefined)
  assert.equal(fromScript.kind, 'node')
  assert.equal(fromScript.args[0], script)

  const binary = path.join(directory, process.platform === 'win32' ? 'sculta-mcp.exe' : 'sculta-mcp')
  await fsp.writeFile(binary, 'stub')
  const fromBinary = resolveMcpLauncher(normalizeConfig({ mcpCommand: binary }), directory, undefined)
  assert.equal(fromBinary.kind, 'binary')
  assert.equal(fromBinary.command, binary)
})

test('npx is available when npm is installed', async (t) => {
  const directory = await tempdir(t)
  const npxCli = findNpxCli(normalizeConfig({}))
  if (npxCli === undefined) {
    t.skip('npx-cli.js not found on this machine')
    return
  }
  const launcher = resolveCliLauncher(normalizeConfig({ runtime: 'npx' }), directory)
  assert.equal(launcher.kind, 'npx')
  assert.ok(launcher.args.includes('sculta'))
  assert.ok(launcher.args.includes('-p'))
  assert.ok(launcher.args.includes('sculta-3d@0.4.6'))
})

test('the child environment scrubs npm task variables and applies config.env', () => {
  const env = childEnvironment(normalizeConfig({ env: { BLENDER_BIN: 'C:/Blender/blender.exe' } }))
  assert.equal(env.BLENDER_BIN, 'C:/Blender/blender.exe')
  assert.equal(env.npm_package_name, undefined)
  assert.equal(env.npm_config_argv, undefined)
})
