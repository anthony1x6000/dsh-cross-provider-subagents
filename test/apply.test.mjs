/**
 * Activation: the row wires the seed to the live LLM runtime and never throws
 * into the Harness, whatever the catalog does.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { apply } from '../index.js'

/** Fake host context: records log lines and event listeners, serves `llm`. */
function fakeCtx(llm) {
  const lines = []
  const listeners = []
  const record = (level) => (message) => lines.push({ level, message })
  return {
    lines,
    listeners,
    get: (service) => (service === 'llm' ? llm : undefined),
    on: (name, listener, options) => {
      listeners.push({ name, listener, options })
      return () => {}
    },
    logger: { info: record('info'), warn: record('warn'), error: record('error'), debug: record('debug') },
  }
}

const text = (ctx) => ctx.lines.map((line) => `${line.level} ${line.message}`).join('\n')

const liveLlm = {
  listProviders: () => [{ id: 'opencode-go' }, { id: 'claude-code' }],
  listModels: async (id) => (id === 'claude-code'
    ? [{ id: 'sonnet' }, { id: 'opus' }]
    : [{ id: 'deepseek-v4.1-flash' }, { id: 'glm-5.3' }]),
}

test('apply seeds new Sessions from the live catalog', async () => {
  const ctx = fakeCtx(liveLlm)
  await apply(ctx, {})
  const [registration] = ctx.listeners
  assert.equal(registration.name, 'agent/created')
  assert.deepEqual(registration.options, { prepend: true })
  assert.match(text(ctx), /4 route\(s\) from 2 provider\(s\)/)
})

test('apply records the routes on a Session DSH is creating', async () => {
  const ctx = fakeCtx(liveLlm)
  await apply(ctx, {})
  const log = []
  const session = {
    header: {},
    firstLiveSeq: 0,
    eventAt: () => undefined,
    append: (type, data) => log.push({ type, data }),
  }
  ctx.listeners[0].listener({ agent: { session } })
  assert.equal(log.length, 1)
  assert.equal(log[0].type, 'subagent/model-selection-policy')
  assert.deepEqual(log[0].data.allowedModels.map((route) => `${route.provider}/${route.model}`), [
    'claude-code/opus',
    'claude-code/sonnet',
    'opencode-go/deepseek-v4.1-flash',
    'opencode-go/glm-5.3',
  ])
})

test('apply stays inert when disabled', async () => {
  const ctx = fakeCtx(liveLlm)
  await apply(ctx, { enabled: false })
  assert.equal(ctx.listeners.length, 0)
  assert.equal(ctx.lines.length, 0)
})

test('apply warns instead of throwing when there is no llm service', async () => {
  const ctx = fakeCtx(undefined)
  await apply(ctx, {})
  assert.match(text(ctx), /no llm service/)
})

test('apply survives a runtime whose catalog cannot be read', async () => {
  const ctx = fakeCtx({
    listProviders: () => [{ id: 'broken' }],
    listModels: async () => {
      throw new Error('catalog offline')
    },
  })
  await apply(ctx, {})
  assert.match(text(ctx), /catalog offline/)
  assert.match(text(ctx), /record no subagent model-selection policy/)
})
