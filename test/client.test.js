import assert from 'node:assert/strict'
import { promises as fsp } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { liveImagePath, liveStatePath } from '../lib/live.js'

const pluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

test('the manifest exposes a web client half', async () => {
  const manifest = JSON.parse(await fsp.readFile(path.join(pluginRoot, 'package.json'), 'utf8'))
  assert.equal(manifest.exports['./client'], './client.js')
  assert.ok(manifest.files.includes('client.js'))
  assert.equal(manifest.dsh.client.platform, 'web')
  assert.equal(manifest.dsh.client.immediately, true)
  assert.ok(manifest.dsh.client.inject.includes('@deepseek-ai/dsh-api-workspace-files'))
  assert.ok(manifest.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-sidebar-right'))
})

test('the client module registers under the package name and reads the Host feed paths', async () => {
  const text = await fsp.readFile(path.join(pluginRoot, 'client.js'), 'utf8')
  assert.match(text, /id: 'dsh-forma'/u)
  assert.match(text, /sidebar\.right\.pane\.tab/u)
  assert.match(text, /conversation\.session\.header\.actions/u)
  assert.match(text, /ctx\.remote\.workspaceFiles\.read\(/u)
  assert.match(text, /ctx\.remote\.workspaceFiles\.readBytes\(/u)

  // The Client reproduces the Host's session-key sanitizer and relative paths.
  assert.equal(liveStatePath('session/with space'), '.sculta-live/session_with_space/state.json')
  assert.equal(liveImagePath('session/with space'), '.sculta-live/session_with_space/preview.png')
  assert.match(text, /\.sculta-live\/\$\{liveKey\(sessionId\)\}\/state\.json/u)
  assert.match(text, /\.sculta-live\/\$\{liveKey\(sessionId\)\}\/preview\.png/u)
  assert.match(text, /replace\(\/\[\^A-Za-z0-9_-\]\/g, '_'\)/u)
})
