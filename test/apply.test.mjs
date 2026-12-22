/**
 * Activation: the row wires the live selection service and legacy Session
 * seeding to the live LLM runtime, and never throws into the Harness,
 * whatever the catalog does.
 */
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, test } from 'node:test'

import { apply } from '../index.js'

// Every apply() saves its catalog to the harness route cache, so each test gets its own home.
beforeEach(() => {
  process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'cross-provider-apply-'))
})

/** Fake host context: records logs/listeners/provided services, serves `llm`. */
function fakeCtx(llm) {
  const lines = []
  const listeners = []
  const sections = []
  const provided = new Map()
  const record = (level) => (message) => lines.push({ level, message })
  const systemPrompt = {
    section: (section) => {
      sections.push(section)
      return () => {
        const at = sections.indexOf(section)
        if (at >= 0) sections.splice(at, 1)
      }
    },
    getSectionOrder: (name) => (name === 'TOOL_SUBAGENT' ? 2800 : undefined),
  }
  return {
    lines,
    listeners,
    sections,
    provided,
    get: (service) => {
      if (service === 'llm') return llm
      if (service === 'systemPrompt') return systemPrompt
      return provided.get(service)
    },
    provide: (name, value) => {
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
const listenerOf = (ctx, name) => ctx.listeners.find((entry) => entry.name === name)

const liveLlm = {
  listProviders: () => [{ id: 'opencode-go' }, { id: 'claude-code' }],
  listModels: async (id) => (id === 'claude-code'
    ? [{ id: 'sonnet' }, { id: 'opus' }]
    : [{ id: 'deepseek-v4.1-flash' }, { id: 'glm-5.3' }]),
}

test('apply exposes every live route through the Host selection service', async () => {
  const ctx = fakeCtx(liveLlm)
  await apply(ctx, {})
  const service = ctx.provided.get('subagentModelSelection')
  assert.ok(service)
  assert.deepEqual(service.allowedRoutes().map((route) => `${route.provider}/${route.model}`), [
    'claude-code/opus',
    'claude-code/sonnet',
    'opencode-go/deepseek-v4.1-flash',
    'opencode-go/glm-5.3',
  ])
  assert.equal(service.defaultRoute(), undefined)
  assert.match(text(ctx), /4 route\(s\) from 2 provider\(s\)/)
})

test('apply tells agents to use only offered routes and never add a model under another provider', async () => {
  const ctx = fakeCtx(liveLlm)
  await apply(ctx, {})
  const rule = ctx.sections.find((section) => section.name === 'subagent-routes:policy')
  assert.ok(rule, 'the route-selection rule is contributed')
  assert.equal(rule.order, 2801)
  assert.match(rule.text, /only the routes currently offered/i)
  assert.match(rule.text, /Never add, enable, alias, or reconfigure a model under another provider/i)
  assert.match(rule.text, /tell the user it is unavailable/i)
  assert.match(rule.text, /let the user decide/i)
})

test('apply still seeds the legacy per-Session policy event first', async () => {
  const ctx = fakeCtx(liveLlm)
  await apply(ctx, {})
  const created = listenerOf(ctx, 'agent/created')
  assert.ok(created)
  assert.deepEqual(created.options, { prepend: true })
  const log = []
  const session = {
    header: {},
    firstLiveSeq: 0,
    eventAt: () => undefined,
    append: (type, data) => log.push({ type, data }),
  }
  created.listener({ agent: { session } })
  assert.equal(log.length, 1)
  assert.equal(log[0].type, 'subagent/model-selection-policy')
  assert.deepEqual(log[0].data.allowedModels.map((route) => `${route.provider}/${route.model}`), [
    'claude-code/opus',
    'claude-code/sonnet',
    'opencode-go/deepseek-v4.1-flash',
    'opencode-go/glm-5.3',
  ])
})

test('apply watches adapter and catalog changes for live route refreshes', async () => {
  const ctx = fakeCtx(liveLlm)
  await apply(ctx, {})
  assert.ok(listenerOf(ctx, 'llm/adapters-updated'))
  assert.ok(listenerOf(ctx, 'llm/models-updated'))
})

test('apply enriches failed subagent calls with the live provider and model catalog', async () => {
  const ctx = fakeCtx(liveLlm)
  await apply(ctx, {})
  const hook = listenerOf(ctx, 'tools/post-execute')
  assert.ok(hook)
  const decision = await hook.listener(
    { name: 'subagent' },
    {
      isError: true,
      error: { message: 'route not allowed', info: { name: 'SubagentError', code: 'MODEL_ROUTE_NOT_ALLOWED' } },
      content: [{ type: 'text', text: 'Error: route not allowed' }],
    },
    async () => ({ kind: 'accept' }),
  )
  assert.equal(decision.content.length, 2)
  assert.match(decision.content[1].text, /Valid providers: claude-code, opencode-go/)
  assert.match(decision.content[1].text, /opencode-go: deepseek-v4\.1-flash, glm-5\.3/)
})

test('apply stays inert when disabled', async () => {
  const ctx = fakeCtx(liveLlm)
  await apply(ctx, { enabled: false })
  assert.equal(ctx.listeners.length, 0)
  assert.equal(ctx.sections.length, 0)
  assert.equal(ctx.provided.size, 0)
  assert.equal(ctx.lines.length, 0)
})

test('apply warns instead of throwing when there is no llm service', async () => {
  const ctx = fakeCtx(undefined)
  await apply(ctx, {})
  assert.match(text(ctx), /no llm service/)
  assert.equal(ctx.provided.size, 0)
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
  assert.match(text(ctx), /explicit subagent route selection is off/)
  // No catalog means no routes; the service still exists but reports selection off.
  assert.equal(ctx.provided.get('subagentModelSelection').allowedRoutes(), undefined)
})
