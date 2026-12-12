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

import { DEFAULT_MODELS, missingModels, normalizeConfig } from '../lib/validate.js'

const root = join(import.meta.dirname, '..')
const patch = readFileSync(join(root, 'cordis.patch.yml'), 'utf8')

/** Allowed model ids the bundle patch grants, in patch order. */
function patchedAllowedModels() {
  const start = patch.indexOf('allowedModels:')
  assert.notEqual(start, -1, 'patch must set allowedModels')
  const section = patch.slice(start)
  return [...section.matchAll(/model:\s*(\S+)/g)].map((match) => match[1])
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
  ])
})

test('the patch targets the subagent model-selection settings row, enabled', () => {
  assert.match(patch, /^- id: subagent-model-selection-settings$/m)
  assert.doesNotMatch(patch, /^ *- id: include:/m)
  assert.match(patch, /enabled: true/)
})

test('the host defaults stay in sync with the patch allowlist', () => {
  assert.deepEqual([...DEFAULT_MODELS], patchedAllowedModels())
})

test('normalizeConfig defaults to opencode-go and the shipped models', () => {
  const config = normalizeConfig()
  assert.equal(config.provider, 'opencode-go')
  assert.deepEqual([...config.models], [...DEFAULT_MODELS])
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
