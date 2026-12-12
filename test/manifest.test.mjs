/**
 * Manifest and bundle-resource checks, mirroring the sibling bundles: the
 * patch composes the settings override and this plugin's own row, and every
 * shipped resource exists inside its documented limits.
 */
import assert from 'node:assert/strict'
import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'

const root = join(import.meta.dirname, '..')
const read = (file) => readFileSync(join(root, file), 'utf8')

test('package.json is a Host-only bundle manifest', () => {
  const manifest = JSON.parse(read('package.json'))
  assert.equal(manifest.name, 'dsh-opencode-go-subagents')
  assert.equal(manifest.type, 'module')
  assert.equal(manifest.exports['.'], './index.js')
  assert.equal(manifest.exports['./icon'], './icon.svg')
  assert.ok(manifest.exports['./locale/*.json'])
  assert.equal(manifest.dsh.bundle.patch, './cordis.patch.yml')
  for (const file of ['index.js', 'lib', 'cordis.patch.yml', 'locale/*.json', 'icon.svg', 'README.md', 'CHANGELOG.md', 'LICENSE']) {
    assert.ok(manifest.files.includes(file), `files must ship ${file}`)
  }
  assert.equal(manifest.repository.url, 'git+https://github.com/anthony1x6000/dsh-opencode-go-subagents.git')
})

test('the patch inserts this plugin row', () => {
  const patch = read('cordis.patch.yml')
  assert.match(patch, /id: opencode-go-subagents/)
  assert.match(patch, /name: 'dsh-opencode-go-subagents'/)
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
