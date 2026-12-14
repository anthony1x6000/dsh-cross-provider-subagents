/**
 * Seeding behavior. The projection that reads a Session's
 * `subagent/model-selection-policy` keeps the FIRST event it sees, so the seed
 * must be in the log before DSH's own (static) append — that ordering is what
 * these tests pin down.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { POLICY_EVENT, installSessionPolicySeed } from '../lib/seed.js'

const PROVIDERS = {
  'claude-code': ['opus', 'sonnet'],
  'opencode-go': ['deepseek-v4.1-flash'],
}

/** Fake `llm` service. */
function fakeLlm(providers = PROVIDERS) {
  return {
    listProviders: () => Object.keys(providers).map((id) => ({ id })),
    listModels: async (id) => providers[id].map((model) => ({ id: model })),
  }
}

/** Fake Session: an append-only event log plus the fields DSH exposes. */
function fakeSession({ origin, firstLiveSeq = 0, events = [] } = {}) {
  const log = [...events]
  const session = {
    log,
    header: { origin },
    firstLiveSeq,
    eventAt: (seq) => log[seq],
    append(type, data) {
      log.push({ type, seq: log.length, time: 0, data: structuredClone(data) })
    },
  }
  return session
}

/** Fake context that records listener registrations like Cordis does. */
function fakeCtx() {
  const listeners = []
  return {
    listeners,
    on(name, listener, options) {
      listeners.push({ name, listener, options })
      return () => {}
    },
    logger: { info() {}, warn() {}, error() {}, debug() {} },
  }
}

const policyEvents = (session) => session.log.filter((event) => event.type === POLICY_EVENT)

test('a new Session records every live route', async () => {
  const ctx = fakeCtx()
  const seed = installSessionPolicySeed(ctx, { llm: fakeLlm(), logger: ctx.logger })
  await seed.start()
  const session = fakeSession()
  const result = seed.seed(session)
  assert.deepEqual(result, { seeded: true, reason: 'appended' })
  assert.deepEqual(
    policyEvents(session)[0].data.allowedModels.map((route) => `${route.provider}/${route.model}`),
    ['claude-code/opus', 'claude-code/sonnet', 'opencode-go/deepseek-v4.1-flash'],
  )
})

test('the seeding listener is registered first on agent/created', () => {
  // DSH's own listener appends the static row; a later listener can never
  // change the projection. Prepending is the whole mechanism.
  const ctx = fakeCtx()
  installSessionPolicySeed(ctx, { llm: fakeLlm() })
  assert.equal(ctx.listeners.length, 1)
  assert.equal(ctx.listeners[0].name, 'agent/created')
  assert.deepEqual(ctx.listeners[0].options, { prepend: true })
})

test('the seeded policy wins the append race against a delayed static one', async () => {
  // Mirrors the core listener: it awaits its projection registration, then
  // appends the static list unless the Session already carries a policy.
  const ctx = fakeCtx()
  const seed = installSessionPolicySeed(ctx, { llm: fakeLlm(), logger: ctx.logger })
  await seed.start()
  const session = fakeSession()
  const staticList = [{ provider: 'opencode-go', model: 'one-model' }]
  const core = async () => {
    await Promise.resolve()
    if (policyEvents(session).length > 0) return
    session.append(POLICY_EVENT, { allowedModels: staticList })
  }
  const serial = async () => {
    // ctx.serial awaits each listener in order; prepend put ours first.
    for (const entry of ctx.listeners) await entry.listener({ agent: { session } })
    await core()
  }
  await serial()
  const recorded = policyEvents(session)
  assert.equal(recorded.length, 1)
  assert.equal(recorded[0].data.allowedModels.length, 3)
})

test('a subagent Session inherits its parent policy instead of recording one', async () => {
  const ctx = fakeCtx()
  const seed = installSessionPolicySeed(ctx, { llm: fakeLlm() })
  await seed.start()
  const session = fakeSession({ origin: 'subagent' })
  assert.deepEqual(seed.seed(session), { seeded: false, reason: 'subagent-inherits' })
  assert.equal(policyEvents(session).length, 0)
})

test('a resumed Session keeps the policy it already recorded', async () => {
  const ctx = fakeCtx()
  const seed = installSessionPolicySeed(ctx, { llm: fakeLlm() })
  await seed.start()
  const session = fakeSession({ firstLiveSeq: 42 })
  assert.deepEqual(seed.seed(session), { seeded: false, reason: 'not-fresh' })
  assert.equal(policyEvents(session).length, 0)
})

test('a Session started from a seed prompt records no policy', async () => {
  const ctx = fakeCtx()
  const seed = installSessionPolicySeed(ctx, { llm: fakeLlm() })
  await seed.start()
  const session = fakeSession({ events: [{ type: 'session/end-seed', seq: 0, time: 0, data: {} }] })
  assert.deepEqual(seed.seed(session), { seeded: false, reason: 'seeded-session' })
  assert.equal(policyEvents(session).length, 0)
})

test('nothing is recorded before the catalog resolves', () => {
  const ctx = fakeCtx()
  const seed = installSessionPolicySeed(ctx, { llm: fakeLlm() })
  const session = fakeSession()
  assert.deepEqual(seed.seed(session), { seeded: false, reason: 'routes-pending' })
  assert.equal(policyEvents(session).length, 0)
})

test('a failed catalog read is logged, not thrown, and seeds nothing', async () => {
  const warnings = []
  const ctx = { on: () => () => {}, logger: { info() {}, warn: (message) => warnings.push(message) } }
  const seed = installSessionPolicySeed(ctx, {
    llm: {
      listProviders: () => {
        throw new Error('runtime offline')
      },
    },
    logger: ctx.logger,
  })
  assert.deepEqual(await seed.start(), [])
  assert.match(warnings.join('\n'), /runtime offline/)
  assert.equal(seed.seed(fakeSession()).seeded, false)
})

test('an append failure is logged and the Session is left alone', async () => {
  const warnings = []
  const ctx = { on: () => () => {}, logger: { info() {}, warn: (message) => warnings.push(message) } }
  const seed = installSessionPolicySeed(ctx, { llm: fakeLlm(), logger: ctx.logger })
  await seed.start()
  const session = fakeSession()
  session.append = () => {
    throw new Error('cannot append before session/created completes')
  }
  assert.deepEqual(seed.seed(session), { seeded: false, reason: 'append-failed' })
  assert.match(warnings.join('\n'), /cannot append before session\/created completes/)
})

test('the boot log names the routes it will record', async () => {
  const lines = []
  const ctx = { on: () => () => {}, logger: { info: (message) => lines.push(message) } }
  const seed = installSessionPolicySeed(ctx, { llm: fakeLlm(), logger: ctx.logger })
  await seed.start()
  assert.match(lines.join('\n'), /3 route\(s\) from 2 provider\(s\)/)
  assert.match(lines.join('\n'), /claude-code\/opus/)
})

test('start() resolves the catalog once and exposes the routes', async () => {
  let calls = 0
  const llm = {
    listProviders: () => {
      calls += 1
      return [{ id: 'p' }]
    },
    listModels: async () => [{ id: 'm' }],
  }
  const seed = installSessionPolicySeed({ on: () => () => {} }, { llm })
  await Promise.all([seed.start(), seed.start()])
  assert.equal(calls, 1)
  assert.deepEqual(seed.routes(), [{ provider: 'p', model: 'm' }])
})

test('a Session created before the live catalog answers is seeded from the cached one', () => {
  // The live collection is still running; only the persisted catalog is known.
  const seed = installSessionPolicySeed(fakeCtx(), {
    llm: fakeLlm(),
    initialRoutes: [{ provider: 'claude-code', model: 'opus' }, { provider: 'opencode-go', model: 'glm-5.3' }],
  })
  const session = fakeSession()
  const result = seed.seed(session)
  assert.equal(result.seeded, true)
  assert.equal(session.log.at(-1).type, POLICY_EVENT)
  assert.deepEqual(session.log.at(-1).data.allowedModels, [
    { provider: 'claude-code', model: 'opus' },
    { provider: 'opencode-go', model: 'glm-5.3' },
  ])
  assert.equal(seed.live(), false)
})

test('the live catalog replaces the cached one for Sessions created later', async () => {
  const saved = []
  const seed = installSessionPolicySeed(fakeCtx(), {
    llm: fakeLlm(),
    initialRoutes: [{ provider: 'stale-route', model: 'stale-model' }],
    onRoutes: (routes) => saved.push(routes),
  })
  assert.equal(seed.routes()[0].provider, 'stale-route')
  await seed.start()
  assert.equal(seed.live(), true)
  assert.deepEqual(seed.routes().map((route) => `${route.provider}/${route.model}`), [
    'claude-code/opus',
    'claude-code/sonnet',
    'opencode-go/deepseek-v4.1-flash',
  ])
  assert.equal(saved.length, 1)
  const session = fakeSession()
  assert.equal(seed.seed(session).seeded, true)
  assert.deepEqual(session.log.at(-1).data.allowedModels, saved[0])
})

test('a malformed cache seeds nothing instead of an empty policy', () => {
  const seed = installSessionPolicySeed(fakeCtx(), { llm: fakeLlm(), initialRoutes: [{ provider: '' }, null] })
  assert.equal(seed.routes(), undefined)
  const session = fakeSession()
  assert.deepEqual(seed.seed(session), { seeded: false, reason: 'routes-pending' })
  assert.equal(session.log.length, 0)
})
