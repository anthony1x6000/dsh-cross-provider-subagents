/**
 * Boot-check behavior: the plugin reports which allowed models the live
 * opencode-go route actually serves, and never throws into activation.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { apply } from '../index.js'

/** Fake host context: captures log lines, serves a fake `llm` service. */
function fakeCtx(llm) {
  const lines = []
  const record = (level) => (message) => lines.push({ level, message })
  return {
    lines,
    get: (service) => (service === 'llm' ? llm : undefined),
    logger: { info: record('info'), warn: record('warn'), error: record('error'), debug: record('debug') },
  }
}

const provider = (id) => ({ id, name: id })
const models = (...ids) => ids.map((id) => ({ id, name: id }))

test('apply reports allowed models the route does not serve, with the catalog hint', async () => {
  // Route serves only deepseek: emberfree is allowed by policy but the
  // installed catalog does not describe muse-ember-1.1-free, so llm-pi-ai
  // cannot serve it. The warning must name the fix.
  const ctx = fakeCtx({
    listProviders: () => [provider('opencode-go')],
    listModels: async () => models('deepseek-v4.1-flash'),
  })
  await apply(ctx, {})
  const warnings = ctx.lines.filter((line) => line.level === 'warn').map((line) => line.message).join('\n')
  assert.match(warnings, /muse-ember-1\.1-free/)
  assert.match(warnings, /dsh-llm-custom-models/)
  assert.match(warnings, /glm-5\.3/)
})

test('apply confirms when every allowed model is served', async () => {
  const ctx = fakeCtx({
    listProviders: () => [provider('opencode-go')],
    listModels: async () => models(
      'muse-ember-1.1-free', 'deepseek-v4.1-flash', 'glm-5.3', 'hy4-flash', 'muse-spark-1.3-contributor',
    ),
  })
  await apply(ctx, {})
  assert.equal(ctx.lines.some((line) => line.level === 'warn'), false)
  assert.match(ctx.lines.map((line) => line.message).join('\n'), /5 of 5/)
})

test('apply never throws: missing provider and failing llm both degrade to log lines', async () => {
  const noProvider = fakeCtx({ listProviders: () => [], listModels: async () => [] })
  await apply(noProvider, {})
  assert.match(noProvider.lines.map((line) => line.message).join('\n'), /opencode-go/)

  const broken = fakeCtx({
    listProviders: () => { throw new Error('llm down') },
    listModels: async () => [],
  })
  await apply(broken, {})
  assert.match(broken.lines.map((line) => line.message).join('\n'), /llm down/)
})
