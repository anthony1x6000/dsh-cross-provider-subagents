import assert from 'node:assert/strict'
import test from 'node:test'
import { cachedProviderUsageText, installUsageTool, readProviderUsageText, USAGE_TOOL_NAME } from '../lib/usage.js'

test('readProviderUsageText returns formatted allowance from providerUsage service', async () => {
  let refreshed = false
  const ctx = {
    get: (name) => (name === 'providerUsage' ? {
      refreshAll: async (force) => { refreshed = force },
      formatSummary: () => '- `opencode-go`: 5h 10% used — 90% remaining\n- `claude-code`: 5h 96% used — BLOCKED (>=95%)',
    } : undefined),
  }
  const text = await readProviderUsageText(ctx, { refresh: true })
  assert.equal(refreshed, true)
  assert.match(text, /opencode-go.*90% remaining/)
  assert.match(text, /claude-code.*BLOCKED/)
  assert.match(cachedProviderUsageText(ctx), /opencode-go/)
})

test('readProviderUsageText returns undefined when providerUsage is absent', async () => {
  const ctx = { get: () => undefined }
  assert.equal(await readProviderUsageText(ctx), undefined)
  assert.equal(cachedProviderUsageText(ctx), undefined)
})

test('installUsageTool registers get_provider_usage and returns live summary', async () => {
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
  const result = await registered.execute({ refresh: false })
  assert.match(result.content[0].text, /opencode-go.*95% remaining/)
})
