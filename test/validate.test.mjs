/**
 * Repro for session-ab9cce6c: a parent on opencode-go could not launch
 * subagents on the other models its own route serves.
 *
 * That session's subagent policy allowed only opencode-go/deepseek-v4.1-flash,
 * so `list_subagent_models` hid every other route model and explicit launches
 * failed with `child LLM route "opencode-go/glm-5.3" is not allowed for this
 * Session`. The bundle patch must therefore allow every model the shipped
 * opencode-go route serves, and the host check must flag an allowed model the
 * route does not actually serve (no route pin, or — for muse-ember-1.1-free —
 * no catalog description).
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'

import { CROSS_MODELS, CROSS_PROVIDER, DEFAULT_MODELS, missingModels, normalizeConfig } from '../lib/validate.js'

const root = join(import.meta.dirname, '..')
const patch = readFileSync(join(root, 'cordis.patch.yml'), 'utf8')

/** Allowed `provider/model` routes the bundle patch grants, in patch order. */
function patchedAllowedRoutes() {
  const start = patch.indexOf('allowedModels:')
  assert.notEqual(start, -1, 'patch must set allowedModels')
  const section = patch.slice(start)
  return [...section.matchAll(/provider:\s*(\S+)\s*\n\s*model:\s*(\S+)/g)].map((match) => `${match[1]}/${match[2]}`)
}

/** Allowed model ids the bundle patch grants, in patch order. */
function patchedAllowedModels() {
  return patchedAllowedRoutes().map((route) => route.slice(route.indexOf('/') + 1))
}

test('the patch allows every model on the shipped opencode-go route', () => {
  // The reported failures: glm-5.3 refused, and "emberfree" (the display name
  // of muse-ember-1.1-free) refused. Both real ids must be allowed.
  assert.deepEqual(patchedAllowedModels(), [
    'muse-ember-1.1-free',
    'deepseek-v4.1-flash',
    'glm-5.3',
    'hy4-flash',
    'muse-spark-1.3-contributor',
    'sonnet',
    'opus',
    'haiku',
    'fable',
  ])
})

test('opencode-go sessions may launch claude-code children (and vice versa)', () => {
  // Repro (session-ab9cce6c): an Ember parent was told to offload hard work
  // to Sonnet, but claude-code/sonnet was not in the recorded policy, so every
  // launch failed with `is not allowed for this Session`. The Claude aliases
  // are the ids the claude-driver catalog serves, so they belong in the patch.
  assert.deepEqual(patchedAllowedRoutes().slice(5), [
    'claude-code/sonnet',
    'claude-code/opus',
    'claude-code/haiku',
    'claude-code/fable',
  ])
  assert.equal(CROSS_PROVIDER, 'claude-code')
  assert.deepEqual([...CROSS_MODELS], ['sonnet', 'opus', 'haiku', 'fable'])
})

test('the patch targets the subagent model-selection settings row, enabled', () => {
  assert.match(patch, /^- id: subagent-model-selection-settings$/m)
  assert.doesNotMatch(patch, /^ *- id: include:/m)
  assert.match(patch, /enabled: true/)
})

test('the host defaults stay in sync with the patch allowlist', () => {
  assert.deepEqual([...DEFAULT_MODELS], patchedAllowedModels().slice(0, DEFAULT_MODELS.length))
  assert.deepEqual([...CROSS_MODELS], patchedAllowedModels().slice(DEFAULT_MODELS.length))
})

test('normalizeConfig defaults to opencode-go and the shipped models', () => {
  const config = normalizeConfig()
  assert.equal(config.provider, 'opencode-go')
  assert.deepEqual([...config.models], [...DEFAULT_MODELS])
  assert.equal(config.crossProvider, 'claude-code')
  assert.deepEqual([...config.crossModels], [...CROSS_MODELS])
})

test('normalizeConfig keeps the old provider/models shape working', () => {
  // Backwards compat: a profile row written before the cross-provider fields
  // existed must still normalize, with the cross defaults filled in.
  const config = normalizeConfig({ provider: 'opencode', models: ['glm-5.3'] })
  assert.equal(config.crossProvider, 'claude-code')
  assert.deepEqual([...config.crossModels], [...CROSS_MODELS])
})

test('normalizeConfig ignores unusable values instead of failing the boot check', () => {
  const config = normalizeConfig({ provider: '', models: 'glm-5.3' })
  assert.equal(config.provider, 'opencode-go')
  assert.deepEqual([...config.models], [...DEFAULT_MODELS])
  const custom = normalizeConfig({ provider: 'opencode', models: ['glm-5.3', '', 7, 'glm-5.3'] })
  assert.equal(custom.provider, 'opencode')
  assert.deepEqual([...custom.models], ['glm-5.3'])
})

test('missingModels reports allowed models the route does not serve', () => {
  assert.deepEqual(missingModels(['glm-5.3', 'deepseek-v4.1-flash'], ['glm-5.3', 'deepseek-v4.1-flash']), [])
  // muse-ember-1.1-free is absent from the installed pi-ai catalog; without
  // dsh-llm-custom-models describing it, the route cannot serve it.
  assert.deepEqual(missingModels(['deepseek-v4.1-flash'], DEFAULT_MODELS), [
    'muse-ember-1.1-free',
    'glm-5.3',
    'hy4-flash',
    'muse-spark-1.3-contributor',
  ])
})
