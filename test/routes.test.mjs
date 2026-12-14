/**
 * Live route enumeration: the policy must mirror whatever the LLM runtime
 * serves right now, with no provider or model id baked into this repo.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { ROUTE_LIMIT, collectRoutes, normalizeRoutes, routeKey } from '../lib/routes.js'

/** Fake `llm` service: `providers` maps provider id to its served model ids. */
function fakeLlm(providers) {
  return {
    listProviders: () => Object.keys(providers).map((id) => ({ id, name: id })),
    listModels: async (id) => {
      const served = providers[id]
      if (served instanceof Error) throw served
      return served.map((model) => ({ provider: id, id: model, name: model }))
    },
  }
}

const pairs = (routes) => routes.map((route) => `${route.provider}/${route.model}`)

test('collectRoutes records every model of every registered provider', async () => {
  const llm = fakeLlm({
    'claude-code': ['opus', 'sonnet', 'claude-opus-5-5'],
    'opencode-go': ['deepseek-v4.1-flash', 'glm-5.3'],
  })
  const { routes, providers, failures } = await collectRoutes(llm)
  // Sorted, so the recorded policy is stable across restarts.
  assert.deepEqual(pairs(routes), [
    'claude-code/claude-opus-5-5',
    'claude-code/opus',
    'claude-code/sonnet',
    'opencode-go/deepseek-v4.1-flash',
    'opencode-go/glm-5.3',
  ])
  assert.deepEqual(providers, ['claude-code', 'opencode-go'])
  assert.deepEqual(failures, [])
})

test('collectRoutes needs no provider or model id from this repo', async () => {
  // A provider that did not exist when this plugin was written still lands in
  // the policy: nothing here knows the name.
  const { routes } = await collectRoutes(fakeLlm({ 'brand-new-route': ['model-with-a-new-id'] }))
  assert.deepEqual(pairs(routes), ['brand-new-route/model-with-a-new-id'])
})

test('collectRoutes skips one failing catalog instead of losing the others', async () => {
  const seen = []
  const { routes, failures } = await collectRoutes(
    fakeLlm({ broken: new Error('catalog offline'), working: ['m'] }),
    { onFailure: (provider, error) => seen.push(`${provider}:${error.message}`) },
  )
  assert.deepEqual(pairs(routes), ['working/m'])
  assert.deepEqual(failures.map((failure) => failure.provider), ['broken'])
  assert.deepEqual(seen, ['broken:catalog offline'])
})

test('collectRoutes ignores malformed catalog entries and duplicate ids', async () => {
  const llm = {
    listProviders: () => [{ id: 'p' }, { id: '' }, { name: 'no id' }, { id: 'p' }],
    listModels: async () => [{ id: 'a' }, { id: '' }, { id: 7 }, null, { id: 'a' }, { id: 'b' }],
  }
  const { routes, providers } = await collectRoutes(llm)
  assert.deepEqual(pairs(routes), ['p/a', 'p/b'])
  assert.deepEqual(providers, ['p'])
})

test('collectRoutes leaves a model-less provider out of the provider list', async () => {
  const { routes, providers } = await collectRoutes(fakeLlm({ empty: [], served: ['m'] }))
  assert.deepEqual(pairs(routes), ['served/m'])
  assert.deepEqual(providers, ['served'])
})

test('collectRoutes caps a runaway catalog at the limit', async () => {
  const many = Array.from({ length: 400 }, (_, index) => `model-${String(index).padStart(3, '0')}`)
  const { routes } = await collectRoutes(fakeLlm({ p: many }))
  assert.equal(routes.length, ROUTE_LIMIT)
  assert.equal(routes.at(-1).model, 'model-255')
})

test('collectRoutes refuses a host without the llm service', async () => {
  await assert.rejects(() => collectRoutes(undefined), { name: 'TypeError' })
})

test('normalizeRoutes dedupes, caps, and drops unusable entries', () => {
  const routes = normalizeRoutes([
    { provider: 'p', model: 'm' },
    { provider: 'p', model: 'm' },
    { provider: '', model: 'm' },
    { provider: 'p', model: '' },
    { provider: 'p' },
    null,
    { provider: 'q', model: 'n' },
  ])
  assert.deepEqual(pairs(routes), ['p/m', 'q/n'])
  assert.equal(routeKey('p', 'm') === routeKey('p', 'm'), true)
  assert.equal(routeKey('p', 'm') === routeKey('p', 'n'), false)
})

test('a provider that never answers is reported and skipped, not awaited forever', async () => {
  const hung = new Promise(() => {})
  const llm = {
    listProviders: () => [{ id: 'hung-route' }, { id: 'opencode-go' }],
    listModels: (id) => (id === 'hung-route' ? hung : Promise.resolve([{ id: 'deepseek-v4.1-flash' }])),
  }
  const failures = []
  const { routes, providers, failures: reported } = await collectRoutes(llm, {
    timeoutMs: 25,
    onFailure: (provider) => failures.push(provider),
  })
  assert.deepEqual(pairs(routes), ['opencode-go/deepseek-v4.1-flash'])
  assert.deepEqual(providers, ['opencode-go'])
  assert.deepEqual(reported.map((entry) => entry.provider), ['hung-route'])
  assert.deepEqual(failures, ['hung-route'])
  assert.match(reported[0].error.message, /did not answer within 25ms/)
})

test('a zero budget disables the per-provider timeout', async () => {
  const { routes } = await collectRoutes(fakeLlm({ 'opencode-go': ['glm-5.3'] }), { timeoutMs: 0 })
  assert.deepEqual(pairs(routes), ['opencode-go/glm-5.3'])
})
