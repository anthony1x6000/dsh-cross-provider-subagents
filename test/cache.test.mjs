/**
 * The persisted route cache is what lets a Session created right after boot
 * record a policy before the live catalog has answered.
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'

import { defaultCachePath, loadRouteCache, saveRouteCache } from '../lib/cache.js'

function workdir() {
  const dir = mkdtempSync(join(tmpdir(), 'cross-provider-subagents-cache-'))
  return { dir, path: join(dir, 'nested', 'routes.json'), dispose: () => rmSync(dir, { recursive: true, force: true }) }
}

const ROUTES = [
  { provider: 'claude-code', model: 'opus' },
  { provider: 'opencode-go', model: 'glm-5.3' },
]

test('a saved catalog loads back with its routes and timestamp', () => {
  const { path, dispose } = workdir()
  try {
    assert.equal(saveRouteCache(path, ROUTES), true)
    const loaded = loadRouteCache(path)
    assert.deepEqual(loaded.routes, ROUTES)
    assert.match(loaded.collectedAt, /^\d{4}-\d{2}-\d{2}T/)
    // mode 0o600: the catalog names private routes, not secrets, but keep it tight.
    assert.equal(JSON.parse(readFileSync(path, 'utf8')).version, 1)
  } finally {
    dispose()
  }
})

test('an unreadable, foreign, or empty cache is simply absent', () => {
  const { dir, path, dispose } = workdir()
  mkdirSync(dirname(path), { recursive: true })
  try {
    assert.equal(loadRouteCache(path), undefined)
    writeFileSync(path, 'not json')
    assert.equal(loadRouteCache(path), undefined)
    writeFileSync(path, JSON.stringify({ version: 99, routes: ROUTES }))
    assert.equal(loadRouteCache(path), undefined)
    writeFileSync(path, JSON.stringify({ version: 1, routes: [] }))
    assert.equal(loadRouteCache(path), undefined)
    writeFileSync(path, JSON.stringify({ version: 1, routes: [{ provider: '', model: 'x' }, { provider: 'p' }] }))
    assert.equal(loadRouteCache(path), undefined)
    assert.equal(loadRouteCache(join(dir, 'missing', 'routes.json')), undefined)
  } finally {
    dispose()
  }
})

test('malformed and duplicate entries are dropped rather than cached', () => {
  const { path, dispose } = workdir()
  try {
    saveRouteCache(path, [...ROUTES, { provider: 'claude-code', model: 'opus' }, { provider: '', model: 'x' }, null])
    assert.deepEqual(loadRouteCache(path).routes, ROUTES)
  } finally {
    dispose()
  }
})

test('saving nothing leaves the previous catalog alone', () => {
  const { path, dispose } = workdir()
  try {
    saveRouteCache(path, ROUTES)
    assert.equal(saveRouteCache(path, []), false)
    assert.deepEqual(loadRouteCache(path).routes, ROUTES)
  } finally {
    dispose()
  }
})

test('defaultCachePath honours DSH_HOME and falls back to ~/.dsh', () => {
  assert.equal(defaultCachePath({ DSH_HOME: '/tmp/home' }), '/tmp/home/storages/cross-provider-subagents/routes.json')
  assert.equal(defaultCachePath({ HOME: '/home/someone' }), '/home/someone/.dsh/storages/cross-provider-subagents/routes.json')
})
