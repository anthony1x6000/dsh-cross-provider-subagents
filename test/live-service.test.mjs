/**
 * Live Host model-selection service (DSH >= 0.2.2-rc.3).
 *
 * Current DSH reads `ctx.subagentModelSelection.allowedRoutes()` at each
 * delegation instead of a Session-log policy event. The plugin therefore
 * provides that service itself, backed by the live LLM route catalog, and
 * refreshes it when provider catalogs change.
 */
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, test } from 'node:test'

import { apply } from '../index.js'
import { installLiveSelection } from '../lib/live.js'

// Every apply() saves its catalog to the harness route cache, so each test gets its own home.
beforeEach(() => {
  process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'cross-provider-live-'))
})

/** Fake host context that records listeners, logs, and provided services. */
function fakeCtx(llm, services = {}) {
  const lines = []
  const listeners = []
  const provided = new Map(Object.entries(services))
  const record = (level) => (message) => lines.push({ level, message })
  return {
    lines,
    listeners,
    provided,
    get: (name) => (name === 'llm' ? llm : provided.get(name)),
    provide: (name, value) => {
      if (provided.has(name)) throw new Error(`service "${name}" has been registered`)
      provided.set(name, value)
      return () => provided.delete(name)
    },
    on: (name, listener, options) => {
      listeners.push({ name, listener, options })
      return () => {}
    },
    logger: { info: record('info'), warn: record('warn'), error: record('error'), debug: record('debug') },
  }
}

const text = (ctx) => ctx.lines.map((line) => `${line.level} ${line.message}`).join('\n')

/** Mutable provider catalog so a test can simulate adapters appearing later. */
function dynamicLlm(initial) {
  const providers = new Map(Object.entries(initial))
  return {
    providers,
    listProviders: () => [...providers.keys()].map((id) => ({ id, name: id })),
    listModels: async (id) => {
      const served = providers.get(id)
      if (served instanceof Error) throw served
      return (served ?? []).map((model) => ({ provider: id, id: model, name: model }))
    },
  }
}

const pairs = (routes) => (routes ?? []).map((route) => `${route.provider}/${route.model}`)

test('apply provides a live subagentModelSelection service over every advertised route', async () => {
  const llm = dynamicLlm({
    commandcode: ['deepseek/deepseek-v4.1-flash', 'claude-haiku-5-5'],
    'opencode-go': ['deepseek-v4.1-flash', 'glm-5.3'],
  })
  const ctx = fakeCtx(llm)
  await apply(ctx, {})
  const service = ctx.provided.get('subagentModelSelection')
  assert.ok(service, 'the live selection service is provided')
  assert.deepEqual(pairs(service.allowedRoutes()), [
    'commandcode/claude-haiku-5-5',
    'commandcode/deepseek/deepseek-v4.1-flash',
    'opencode-go/deepseek-v4.1-flash',
    'opencode-go/glm-5.3',
  ])
  assert.equal(service.defaultRoute(), undefined)
})

test('the live service refreshes when provider routes or model catalogs change', async () => {
  const llm = dynamicLlm({ 'opencode-go': ['glm-5.3'] })
  const ctx = fakeCtx(llm)
  await apply(ctx, {})
  const service = ctx.provided.get('subagentModelSelection')
  assert.deepEqual(pairs(service.allowedRoutes()), ['opencode-go/glm-5.3'])

  // A provider added after boot must become selectable without a restart.
  llm.providers.set('commandcode', ['claude-haiku-5-5'])
  const adapters = ctx.listeners.find((entry) => entry.name === 'llm/adapters-updated')
  assert.ok(adapters, 'adapter updates are watched')
  await adapters.listener()
  assert.deepEqual(pairs(service.allowedRoutes()), ['commandcode/claude-haiku-5-5', 'opencode-go/glm-5.3'])

  // A model added to an existing route's catalog refreshes too.
  llm.providers.set('commandcode', ['claude-haiku-5-5', 'deepseek/deepseek-v4.1-flash'])
  const models = ctx.listeners.find((entry) => entry.name === 'llm/models-updated')
  assert.ok(models, 'model catalog updates are watched')
  await models.listener('commandcode')
  assert.deepEqual(pairs(service.allowedRoutes()), [
    'commandcode/claude-haiku-5-5',
    'commandcode/deepseek/deepseek-v4.1-flash',
    'opencode-go/glm-5.3',
  ])
})

test('the live service falls back cleanly when no route is discoverable yet', async () => {
  const ctx = fakeCtx(dynamicLlm({}))
  await apply(ctx, {})
  const service = ctx.provided.get('subagentModelSelection')
  assert.ok(service)
  // undefined tells tool-subagent that model selection is not enabled and the
  // child inherits the parent route, instead of reporting an invalid empty list.
  assert.equal(service.allowedRoutes(), undefined)
})

test('an empty live pass keeps the cached catalog instead of erasing it at boot', async () => {
  const ctx = fakeCtx(dynamicLlm({}))
  const cached = [{ provider: 'opencode-go', model: 'glm-5.3' }]
  const live = installLiveSelection(ctx, { llm: ctx.get('llm'), logger: ctx.logger, initialRoutes: cached })
  await live.start()
  assert.deepEqual(pairs(live.allowedRoutes()), ['opencode-go/glm-5.3'])
})

test('apply leaves an existing subagentModelSelection service in place and says so', async () => {
  const existing = { allowedRoutes: () => [{ provider: 'other', model: 'kept' }] }
  const ctx = fakeCtx(dynamicLlm({ 'opencode-go': ['glm-5.3'] }), { subagentModelSelection: existing })
  await apply(ctx, {})
  assert.equal(ctx.provided.get('subagentModelSelection'), existing)
  assert.match(text(ctx), /subagentModelSelection/)
  assert.match(text(ctx), /already/)
})

test('the service returns a detached route list', async () => {
  const llm = dynamicLlm({ 'opencode-go': ['glm-5.3'] })
  const ctx = fakeCtx(llm)
  await apply(ctx, {})
  const service = ctx.provided.get('subagentModelSelection')
  const routes = service.allowedRoutes()
  routes[0].model = 'mutated'
  assert.equal(service.allowedRoutes()[0].model, 'glm-5.3')
})
