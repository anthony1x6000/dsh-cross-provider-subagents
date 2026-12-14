/**
 * Row configuration: seeding is on by default, and a malformed row can never
 * break activation.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { normalizeConfig } from '../lib/config.js'
import { ROUTE_LIMIT } from '../lib/routes.js'

test('normalizeConfig defaults to seeding enabled with the shipped route cap', () => {
  assert.deepEqual(normalizeConfig(), { enabled: true, limit: ROUTE_LIMIT })
})

test('normalizeConfig honors an explicit opt-out', () => {
  assert.equal(normalizeConfig({ enabled: false }).enabled, false)
})

test('normalizeConfig ignores unusable values instead of failing activation', () => {
  assert.deepEqual(normalizeConfig({ enabled: 'yes', limit: 0 }), { enabled: true, limit: ROUTE_LIMIT })
  assert.deepEqual(normalizeConfig({ limit: 12.5 }), { enabled: true, limit: ROUTE_LIMIT })
  assert.equal(normalizeConfig({ limit: 8 }).limit, 8)
})
