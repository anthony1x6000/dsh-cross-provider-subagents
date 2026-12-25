/**
 * Failure catalog: when a delegation or model-catalog call fails, the error
 * carries the live provider list, the usable subset, every advertised model,
 * and whatever endpoints the runtime actually reports. Nothing here names a
 * provider or model: the catalog is read from the live LLM service.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { collectFailureCatalog, formatFailureCatalog, installFailureCatalog } from '../lib/failure.js'

const providers = (ids) => ids.map((id) => ({ id, name: id }))
const served = (id, ids) => ids.map((model) => ({ provider: id, id: model, name: model }))

function failedResult(code = 'LLM_PROVIDER_NOT_FOUND', message = 'no such provider') {
  return {
    isError: true,
    error: { message, info: { name: 'SubagentError', code } },
    content: [{ type: 'text', text: `Error: ${message}` }],
  }
}

/** Capture the `tools/post-execute` listener installed by the plugin. */
function install(llm, { settings, getSettings, timeoutMs = 25 } = {}) {
  const listeners = []
  const lines = []
  const ctx = {
    get: getSettings ?? ((service) => (service === 'settings' ? settings : undefined)),
    on: (name, listener) => {
      listeners.push({ name, listener })
      return () => {}
    },
    logger: {
      warn: (message) => lines.push(message),
      info: () => {},
      error: () => {},
      debug: () => {},
    },
  }
  installFailureCatalog(ctx, { llm, logger: ctx.logger, timeoutMs })
  return { listeners, lines, hook: listeners[0]?.listener }
}

const alphaBetaLlm = {
  listProviders: () => providers(['beta', 'alpha']),
  listModels: async (id) => served(id, [`${id}-model`]),
  listConfigurableProviders: () => [
    {
      provider: 'alpha',
      displayName: 'Alpha',
      settingsNs: 'ns-alpha',
      settingsPath: ['providers', 'alpha'],
      defaultBaseURL: 'https://default.alpha.example/v1',
      baseURLEnv: ['ALPHA_BASE_URL'],
    },
    {
      provider: 'beta',
      displayName: 'Beta',
      settingsNs: 'ns-beta',
      settingsPath: [],
      baseURLEnv: ['BETA_BASE_URL'],
    },
  ],
}

test('collectFailureCatalog lists every provider, valid subset, all models, and endpoints', async () => {
  const many = Array.from({ length: 300 }, (_, index) => `m-${String(index).padStart(3, '0')}`)
  const llm = {
    listProviders: () => providers(['beta', 'alpha']),
    listModels: async (id) => served(id, id === 'alpha' ? many : ['b1']),
    listConfigurableProviders: alphaBetaLlm.listConfigurableProviders,
  }
  const settings = {
    describe: () => [
      { ns: 'ns-alpha', value: { providers: { alpha: { baseURL: 'https://configured.alpha.example/v1' } } } },
      {
        ns: 'ns-beta',
        value: {
          apiBase: 'https://api.beta.example',
          models: [{ id: 'b1', baseURL: 'https://model.beta.example/v1' }],
        },
      },
    ],
  }
  const catalog = await collectFailureCatalog(llm, { settings })

  assert.deepEqual(catalog.registered, ['alpha', 'beta'])
  assert.deepEqual(catalog.valid, ['alpha', 'beta'])
  assert.deepEqual(catalog.empty, [])
  assert.deepEqual(catalog.failures, [])
  // The failure catalog is not capped by the selection-policy route limit.
  assert.equal(catalog.routes.filter((route) => route.provider === 'alpha').length, 300)

  const alpha = catalog.endpoints.find((entry) => entry.provider === 'alpha')
  assert.deepEqual(alpha.configured, [{ path: 'baseURL', value: 'https://configured.alpha.example/v1' }])
  assert.equal(alpha.defaultBaseURL, 'https://default.alpha.example/v1')
  assert.deepEqual(alpha.baseURLEnv, ['ALPHA_BASE_URL'])

  const beta = catalog.endpoints.find((entry) => entry.provider === 'beta')
  assert.deepEqual(beta.configured.map((entry) => entry.path), ['apiBase', 'models.0.baseURL'])
  assert.equal(beta.defaultBaseURL, undefined)
  assert.deepEqual(beta.baseURLEnv, ['BETA_BASE_URL'])
})

test('collectFailureCatalog separates valid, failing, and empty providers', async () => {
  const llm = {
    listProviders: () => providers(['alpha', 'beta', 'gamma', 'delta']),
    listModels: async (id) => {
      if (id === 'alpha') return served(id, ['a1'])
      if (id === 'beta') throw new Error('catalog offline')
      if (id === 'gamma') return []
      return served(id, ['d1'])
    },
  }
  const catalog = await collectFailureCatalog(llm)

  assert.deepEqual(catalog.registered, ['alpha', 'beta', 'delta', 'gamma'])
  assert.deepEqual(catalog.valid, ['alpha', 'delta'])
  assert.deepEqual(catalog.empty, ['gamma'])
  assert.deepEqual(catalog.failures.map((failure) => failure.provider), ['beta'])
  assert.match(catalog.failures[0].error.message, /catalog offline/)
})

test('collectFailureCatalog tolerates missing or broken endpoint metadata', async () => {
  const base = {
    listProviders: () => providers(['alpha']),
    listModels: async (id) => served(id, ['m']),
  }
  const bare = await collectFailureCatalog(base)
  assert.deepEqual(bare.endpoints, [{ provider: 'alpha', configured: [] }])

  const noisy = {
    ...base,
    listConfigurableProviders: () => {
      throw new Error('directory offline')
    },
  }
  const brokenSettings = {
    describe: () => {
      throw new Error('settings offline')
    },
  }
  const tolerated = await collectFailureCatalog(noisy, { settings: brokenSettings })
  assert.deepEqual(tolerated.endpoints, [{ provider: 'alpha', configured: [] }])

  const absent = await collectFailureCatalog(base, { settings: { describe: () => undefined } })
  assert.deepEqual(absent.endpoints, [{ provider: 'alpha', configured: [] }])
})

test('collectFailureCatalog strips credentials from reported endpoints', async () => {
  const llm = {
    listProviders: () => providers(['alpha']),
    listModels: async (id) => served(id, ['m']),
    listConfigurableProviders: () => [{
      provider: 'alpha',
      displayName: 'Alpha',
      settingsNs: 'ns',
      settingsPath: [],
    }],
  }
  const catalog = await collectFailureCatalog(llm, {
    settings: {
      describe: () => [{
        ns: 'ns',
        value: {
          baseURL: 'https://user:secret@proxy.example/v1?api_key=sk-never-show#frag',
          apiKey: 'sk-never-show',
        },
      }],
    },
  })
  assert.deepEqual(catalog.endpoints[0].configured, [{ path: 'baseURL', value: 'https://proxy.example/v1' }])
  assert.doesNotMatch(formatFailureCatalog(catalog), /sk-never-show|user:secret/)
})

test('collectFailureCatalog reports a hung provider as unavailable at the deadline', async () => {
  const hung = new Promise(() => {})
  const llm = {
    listProviders: () => providers(['alpha', 'hung']),
    listModels: (id) => (id === 'hung' ? hung : Promise.resolve(served(id, ['a1']))),
  }
  const catalog = await collectFailureCatalog(llm, { timeoutMs: 20 })
  assert.deepEqual(catalog.valid, ['alpha'])
  assert.deepEqual(catalog.failures.map((failure) => failure.provider), ['hung'])
  assert.match(catalog.failures[0].error.message, /did not answer within 20ms/)
})

test('collectFailureCatalog reports a runtime catalog outage without throwing', async () => {
  const llm = {
    listProviders: () => {
      throw new Error('no runtime')
    },
  }
  const catalog = await collectFailureCatalog(llm)
  assert.match(catalog.error, /no runtime/)
  assert.deepEqual(catalog.registered, [])
  assert.deepEqual(catalog.valid, [])
  assert.deepEqual(catalog.routes, [])
  assert.deepEqual(catalog.endpoints, [])
})

test('formatFailureCatalog renders providers, valid subset, models, and endpoint status', () => {
  const catalog = {
    registered: ['alpha', 'beta', 'gamma', 'delta'],
    valid: ['alpha', 'beta'],
    empty: ['delta'],
    failures: [{ provider: 'gamma', error: new Error('catalog offline') }],
    routes: [
      { provider: 'alpha', model: 'a1' },
      { provider: 'alpha', model: 'a2' },
      { provider: 'beta', model: 'b1' },
    ],
    endpoints: [
      {
        provider: 'alpha',
        configured: [{ path: 'baseURL', value: 'https://alpha.example/v1' }],
        defaultBaseURL: 'https://default.alpha.example/v1',
        baseURLEnv: ['ALPHA_BASE_URL'],
      },
      { provider: 'beta', configured: [] },
    ],
  }
  const lines = formatFailureCatalog(catalog).split('\n')
  assert.ok(lines.includes('Registered providers: alpha, beta, gamma, delta'))
  assert.ok(lines.includes('Valid providers: alpha, beta'))
  assert.ok(lines.some((line) => line.startsWith('Unavailable providers: gamma (catalog offline)')))
  assert.ok(lines.includes('Providers with no advertised models: delta'))
  assert.ok(lines.includes('Available models:'))
  assert.ok(lines.includes('  alpha: a1, a2'))
  assert.ok(lines.includes('  beta: b1'))
  assert.ok(lines.includes('Valid endpoints:'))
  assert.ok(lines.some((line) => line.includes(
    'alpha: configured baseURL=https://alpha.example/v1; adapter default https://default.alpha.example/v1; endpoint env ALPHA_BASE_URL',
  )))
  assert.ok(lines.some((line) => line.includes('beta: no endpoint reported by the adapter')))
})

test('installFailureCatalog leaves successful and unrelated calls untouched', async () => {
  const { hook } = install(alphaBetaLlm, { settings: { describe: () => [] } })
  let nextCalls = 0
  const next = async () => {
    nextCalls++
    return { kind: 'accept' }
  }

  const success = await hook(
    { name: 'subagent' },
    { isError: false, content: [{ type: 'text', text: 'started subagent' }] },
    next,
  )
  assert.deepEqual(success, { kind: 'accept' })

  const unrelated = await hook({ name: 'read_file' }, failedResult('ENOENT', 'file missing'), next)
  assert.deepEqual(unrelated, { kind: 'accept' })
  assert.equal(nextCalls, 2)
})

test('installFailureCatalog skips the full catalog for non-route subagent failures', async () => {
  const { hook } = install(alphaBetaLlm, { settings: { describe: () => [] } })
  const next = async () => ({ kind: 'accept' })

  const limitHit = await hook(
    { name: 'subagent' },
    failedResult('CONCURRENCY_LIMIT', 'subagent limit reached (active child limit: 8)'),
    next,
  )
  assert.deepEqual(limitHit, { kind: 'accept' })

  const missingPrompt = await hook(
    { name: 'subagent' },
    failedResult('INVALID_ARGS', 'invalid arguments: prompt is required'),
    next,
  )
  assert.deepEqual(missingPrompt, { kind: 'accept' })

  const pairMissing = await hook(
    { name: 'subagent' },
    failedResult('INVALID_ARGS', 'invalid arguments: child LLM provider and model must be supplied together'),
    next,
  )
  assert.equal(pairMissing.kind, 'accept')
  assert.match(pairMissing.content.at(-1).text, /Available models:/)
  assert.match(pairMissing.content.at(-1).text, /Pass both provider and model/i)

  const typoLlm = {
    listProviders: () => providers(['commandcode', 'opencode-go']),
    listModels: async (id) => served(id, [`${id}-model`]),
  }
  const { hook: typoHook } = install(typoLlm, { settings: { describe: () => [] } })
  const badProvider = await typoHook(
    { name: 'delegate' },
    failedResult('INVALID_ARGS', 'delegate: no DSH provider "command-code" is registered'),
    next,
  )
  assert.equal(badProvider.kind, 'accept')
  assert.match(badProvider.content.at(-1).text, /Did you mean provider "commandcode"\?/)
})

test('installFailureCatalog gives an exact one-line fix first for doubled prefix, effort, and missing provider', async () => {
  const next = async () => ({ kind: 'accept' })
  const llm = {
    listProviders: () => providers(['claude-code', 'commandcode', 'opencode-go']),
    listModels: async (id) => {
      if (id === 'claude-code') return served(id, ['opus', 'sonnet'])
      if (id === 'commandcode') return served(id, ['deepseek/deepseek-v4.1-flash'])
      return served(id, ['deepseek-v4.1-flash'])
    },
  }
  const { hook } = install(llm, { settings: { describe: () => [] } })

  const doubledCc = await hook(
    { name: 'subagent', arguments: { provider: 'commandcode', model: 'commandcode/deepseek/deepseek-v4.1-flash' } },
    failedResult('MODEL_ROUTE_NOT_ALLOWED', 'child LLM route "commandcode/commandcode/deepseek/deepseek-v4.1-flash" is not allowed'),
    next,
  )
  const ccLines = doubledCc.content.at(-1).text.split('\n')
  assert.match(ccLines[0], /^Hint: .*provider="commandcode".*model="deepseek\/deepseek-v4\.1-flash"/)

  const doubledClaude = await hook(
    { name: 'subagent' },
    failedResult('MODEL_ROUTE_NOT_ALLOWED', 'child LLM route "claude-code/claude-code/sonnet" is not allowed'),
    next,
  )
  const claudeLines = doubledClaude.content.at(-1).text.split('\n')
  assert.match(claudeLines[0], /^Hint: .*provider="claude-code".*model="sonnet"/)

  const effortNoPair = await hook(
    { name: 'subagent', arguments: { reasoning_effort: 'high' } },
    failedResult('INVALID_ARGS', 'invalid arguments: reasoning_effort requires provider and model'),
    next,
  )
  assert.match(effortNoPair.content.at(-1).text.split('\n')[0], /^Hint: .*provider.*model.*reasoning_effort/i)

  const badEffort = await hook(
    { name: 'subagent', arguments: { provider: 'opencode-go', model: 'deepseek-v4.1-flash', reasoning_effort: 'medium' } },
    failedResult('UNSUPPORTED_REASONING_EFFORT', 'unsupported reasoning effort "medium" for opencode-go/deepseek-v4.1-flash'),
    next,
  )
  assert.match(badEffort.content.at(-1).text.split('\n')[0], /^Hint: .*omit reasoning_effort/i)
})

test('formatFailureCatalog caps huge model lists per provider with a hint', () => {
  const many = Array.from({ length: 30 }, (_, index) => `m-${String(index).padStart(2, '0')}`)
  const text = formatFailureCatalog({
    registered: ['alpha'],
    valid: ['alpha'],
    empty: [],
    failures: [],
    routes: many.map((model) => ({ provider: 'alpha', model })),
    endpoints: [{ provider: 'alpha', configured: [] }],
  })
  assert.match(text, /alpha: .*m-00/)
  assert.match(text, /\(\+10 more; call list_subagent_models\)/)
  assert.doesNotMatch(text, /m-29/)
})

test('installFailureCatalog appends the live catalog to failed subagent calls', async () => {
  const { hook } = install(alphaBetaLlm, { settings: { describe: () => [] } })
  const result = failedResult('LLM_PROVIDER_NOT_FOUND')
  const decision = await hook({ name: 'subagent' }, result, async () => ({ kind: 'accept' }))

  assert.equal(decision.kind, 'accept')
  assert.equal(decision.content.length, 2)
  assert.equal(decision.content[0].text, result.content[0].text)
  const catalogText = decision.content[1].text
  assert.match(catalogText, /Registered providers: alpha, beta/)
  assert.match(catalogText, /Valid providers: alpha, beta/)
  assert.match(catalogText, /alpha: alpha-model/)
  assert.match(catalogText, /beta: beta-model/)
  assert.match(catalogText, /alpha: adapter default https:\/\/default\.alpha\.example\/v1/)
  assert.match(catalogText, /beta: endpoint env BETA_BASE_URL/)
  // The failure itself stays a failure with its original message and code.
  assert.equal(result.isError, true)
  assert.equal(result.content.length, 1)
  assert.equal(result.error.info.code, 'LLM_PROVIDER_NOT_FOUND')
})

test('installFailureCatalog appends to discovery failures, route-code failures, and honours downstream content', async () => {
  const { hook } = install(alphaBetaLlm, { settings: { describe: () => [] } })
  const downstream = {
    kind: 'accept',
    content: [{ type: 'text', text: 'downstream content' }],
    additionalContexts: [{ role: 'user', content: [{ type: 'text', text: 'context' }] }],
  }

  const discovery = await hook(
    { name: 'list_subagent_models' },
    failedResult('MODEL_ROUTE_NOT_ALLOWED'),
    async () => downstream,
  )
  assert.equal(discovery.content.length, 2)
  assert.equal(discovery.content[0].text, 'downstream content')
  assert.match(discovery.content[1].text, /Available models:/)
  assert.equal(discovery.additionalContexts, downstream.additionalContexts)

  const customName = await hook(
    { name: 'ask_models' },
    failedResult('MODEL_UNAVAILABLE'),
    async () => ({ kind: 'accept' }),
  )
  assert.match(customName.content.at(-1).text, /Valid providers: alpha, beta/)
})

test('installFailureCatalog respects a downstream block decision', async () => {
  const { hook } = install(alphaBetaLlm, { settings: { describe: () => [] } })
  const block = {
    kind: 'block',
    feedback: [{ type: 'text', text: 'corrective feedback' }],
    info: { name: 'SubagentError', code: 'MODEL_ROUTE_NOT_ALLOWED' },
  }
  const decision = await hook({ name: 'subagent' }, failedResult(), async () => block)
  assert.equal(decision, block)
})

test('installFailureCatalog reports catalog unavailability while preserving the failure', async () => {
  let broken = false
  const llm = {
    listProviders: () => {
      if (broken) throw new Error('runtime gone')
      return providers(['alpha'])
    },
    listModels: async (id) => served(id, ['m']),
  }
  const { hook } = install(llm, { settings: { describe: () => [] } })
  broken = true
  const result = failedResult()
  const decision = await hook({ name: 'subagent' }, result, async () => ({ kind: 'accept' }))
  assert.equal(decision.content.length, 2)
  assert.match(decision.content[1].text, /Catalog unavailable: runtime gone/)
  assert.equal(decision.content[0].text, result.content[0].text)
})

test('installFailureCatalog hides its own failure and leaves the tool failure unchanged', async () => {
  const llm = {
    listProviders: () => providers(['alpha']),
    listModels: async (id) => served(id, ['m']),
  }
  const { hook, lines } = install(llm, { settings: { describe: () => [] } })
  delete llm.listProviders
  const nextDecision = { kind: 'accept' }
  const decision = await hook({ name: 'subagent' }, failedResult(), async () => nextDecision)
  assert.equal(decision, nextDecision)
  assert.match(lines.join('\n'), /could not list providers and models/)
})

test('installFailureCatalog bounds a slow provider during a failed call', async () => {
  const hung = new Promise(() => {})
  const llm = {
    listProviders: () => providers(['alpha', 'hung']),
    listModels: (id) => (id === 'hung' ? hung : Promise.resolve(served(id, ['a1']))),
  }
  const { hook } = install(llm, { settings: { describe: () => [] }, timeoutMs: 20 })
  const decision = await hook({ name: 'subagent' }, failedResult(), async () => ({ kind: 'accept' }))
  assert.match(decision.content[1].text, /Valid providers: alpha/)
  assert.match(decision.content[1].text, /Unavailable providers: hung/)
})
