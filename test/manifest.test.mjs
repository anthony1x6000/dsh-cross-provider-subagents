/**
 * Manifest and bundle-resource checks: the bundle ships no model list, the
 * patch disables the built-in settings row so the live service owns
 * `subagentModelSelection`, and every shipped resource exists inside its
 * documented limits.
 */
import assert from 'node:assert/strict'
import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'

const root = join(import.meta.dirname, '..')
const read = (file) => readFileSync(join(root, file), 'utf8')

test('package.json is a Host-only bundle manifest', () => {
  const manifest = JSON.parse(read('package.json'))
  assert.equal(manifest.name, 'dsh-cross-provider-subagents')
  assert.equal(manifest.type, 'module')
  assert.equal(manifest.exports['.'], './index.js')
  assert.equal(manifest.exports['./icon'], './icon.svg')
  assert.ok(manifest.exports['./locale/*.json'])
  assert.equal(manifest.dsh.bundle.patch, './cordis.patch.yml')
  for (const file of ['index.js', 'lib', 'scripts', 'cordis.patch.yml', 'locale/*.json', 'icon.svg', 'README.md', 'CHANGELOG.md', 'LICENSE']) {
    assert.ok(manifest.files.includes(file), `files must ship ${file}`)
  }
  assert.equal(manifest.repository.url, 'git+https://github.com/anthony1x6000/dsh-cross-provider-subagents.git')
})

test('the patch inserts this plugin row', () => {
  const patch = read('cordis.patch.yml')
  assert.match(patch, /id: cross-provider-subagents/)
  assert.match(patch, /name: 'dsh-cross-provider-subagents'/)
})

test('the bundle ships no static model list', () => {
  // Routes come from the live LLM runtime, so a name in the patch would only
  // authorise what was true on the day it was written.
  const patch = read('cordis.patch.yml')
  assert.doesNotMatch(patch, /allowedModels/)
  assert.doesNotMatch(patch, /model:/)
  assert.doesNotMatch(patch, /muse-ember|deepseek-v4|glm-5|hy4-flash|sonnet|opus|haiku|fable/)
  assert.doesNotMatch(read('index.js'), /muse-ember|deepseek-v4|glm-5|hy4-flash/)
  assert.doesNotMatch(read('lib/routes.js'), /muse-ember|deepseek-v4|glm-5|hy4-flash|claude-code/)
})

test('the patch disables the built-in settings row', () => {
  // The built-in row would claim `subagentModelSelection` for its static list
  // (or restrict selection to the parent route when disabled), so it must be
  // removed from the composition for the live service to own the name.
  const patch = read('cordis.patch.yml')
  assert.match(patch, /^- id: subagent-model-selection-settings$/m)
  assert.match(patch, /disabled: true/)
  assert.match(patch, /enabled: false/)
  assert.doesNotMatch(patch, /^ *- id: include:/m)
})

test('the row provides the live Host selection service', () => {
  assert.match(read('lib/live.js'), /export const SERVICE = 'subagentModelSelection'/)
  assert.match(read('index.js'), /installLiveSelection/)
  assert.match(read('lib/live.js'), /llm\/adapters-updated/)
  assert.match(read('lib/live.js'), /llm\/models-updated/)
})

test('the migration command is shipped and executable by node', () => {
  const script = read('scripts/migrate-session-policy.mjs')
  assert.match(script.trimStart(), /^#!\/usr\/bin\/env node/)
  assert.ok(script.includes('assertZstdHeaderFrame') || script.includes('not exactly one header line'))
})

test('the locale carries plugin-manager metadata in sentence case', () => {
  const locale = JSON.parse(read('locale/en.json'))
  assert.equal(typeof locale.meta.title, 'string')
  assert.ok(locale.meta.title.trim().length > 3)
  assert.equal(typeof locale.meta.description, 'string')
  assert.ok(locale.meta.description.trim().length > 40)
  assert.equal(locale.meta.title[0], locale.meta.title[0].toUpperCase())
})

test('the icon is a small, script-free SVG inside the package', () => {
  const icon = read('icon.svg')
  assert.match(icon.trimStart(), /^<svg\b/)
  assert.match(icon, /viewBox="0 0 36 36"/)
  assert.match(icon, /width="36" height="36"/)
  assert.equal(/<rect[^>]*x="0"[^>]*y="0"/.test(icon), false)
  assert.match(icon, /role="img"/)
  assert.equal(/<script/i.test(icon), false)
  assert.ok(statSync(join(root, 'icon.svg')).size < 256 * 1024)
})
