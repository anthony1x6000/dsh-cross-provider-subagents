import assert from 'node:assert/strict'
import test from 'node:test'
import { cachedProviderUsageText, installUsageTool, readProviderUsageText, USAGE_TOOL_NAME } from '../lib/usage.js'

test('readProviderUsageText returns formatted allowance from providerUsage service', async () => {
  let refreshed = false
  const ctx = {
    get: (name) => (name === 'providerUsage' ? {
      refreshAll: async (force) => { refreshed = force },
      formatSummary: () => '- `opencode-go`: 5h 10% used — 90% remaining\n- `claude-code`: 5h 96% used — 4% remaining',
    } : undefined),
  }
  const text = await readProviderUsageText(ctx, { refresh: true })
  assert.equal(refreshed, true)
  assert.match(text, /opencode-go.*90% remaining/)
  assert.match(text, /claude-code.*4% remaining/)
  assert.match(cachedProviderUsageText(ctx), /opencode-go/)
})

test('readProviderUsageText returns undefined when providerUsage is absent', async () => {
  const ctx = { get: () => undefined }
  assert.equal(await readProviderUsageText(ctx), undefined)
  assert.equal(cachedProviderUsageText(ctx), undefined)
})

test('installUsageTool registers get_provider_usage with DSH ToolDefinition shape and returns live summary', async () => {
  let registered
  const ctx = {
    get: (name) => {
      if (name === 'tools') return { register: (tool) => { registered = tool; return () => {} } }
      if (name === 'providerUsage') return {
        refreshAll: async () => {},
        formatSummary: () => '- `opencode-go`: 5h 5% used — 95% remaining',
      }
      return undefined
    },
  }
  installUsageTool(ctx)
  assert.equal(registered.name, USAGE_TOOL_NAME)
  assert.equal(registered.parameters.type, 'object')
  assert.equal(registered.parameters.properties.refresh.type, 'boolean')
  assert.equal(registered.host, 'independent')
  assert.equal(typeof registered.output?.render, 'function')
  assert.equal(registered.output?.schema?.type, 'object')
  const value = await registered.execute({ refresh: false })
  assert.equal(value.available, true)
  const rendered = registered.output.render({ refresh: false }, value)
  assert.match(rendered[0].text, /opencode-go.*95% remaining/)
})

test('installUsageTool waits for tools via ctx.inject when tools is mounted later', async () => {
  let registered
  let injectCb
  let effectRan = false
  const ctx = {
    get: (name) => (name === 'providerUsage' ? {
      refreshAll: async () => {},
      formatSummary: () => '- `antigravity-native`: 5h 10% used — 90% remaining',
    } : undefined),
    inject: (services, cb) => {
      assert.deepEqual(services, ['tools'])
      injectCb = cb
    },
  }
  installUsageTool(ctx)
  assert.equal(registered, undefined)
  assert.equal(typeof injectCb, 'function')
  const toolsCtx = {
    get: (name) => (name === 'tools' ? { register: (tool) => { registered = tool; return () => {} } } : undefined),
    effect: (fn) => { effectRan = true; return fn() },
  }
  injectCb(toolsCtx)
  assert.equal(effectRan, true)
  assert.equal(registered.name, USAGE_TOOL_NAME)
  const value = await registered.execute({})
  assert.equal(value.available, true)
  assert.match(registered.output.render({}, value)[0].text, /antigravity-native.*90% remaining/)
})

test('installUsageTool reports unavailable cleanly when providerUsage is absent', async () => {
  let registered
  const ctx = {
    get: (name) => (name === 'tools' ? { register: (tool) => { registered = tool; return () => {} } } : undefined),
  }
  installUsageTool(ctx)
  const value = await registered.execute({})
  assert.equal(value.available, false)
  assert.match(registered.output.render({}, value)[0].text, /not mounted/i)
})

test('readProviderUsageText explains why a provider is pending', async () => {
  const ctx = {
    get: (name) => (name === 'providerUsage' ? {
      refreshAll: async () => {},
      formatSummary: () => '- `claude-code`: usage unavailable (pending)',
    } : undefined),
  }
  const text = await readProviderUsageText(ctx, { refresh: false })
  assert.match(text, /pending.*refresh/i)
})
