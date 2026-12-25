/**
 * Failure catalog for subagent route errors.
 *
 * A failed delegation or model-catalog call is only actionable if the caller
 * can see what the live LLM runtime actually offers: every registered
 * provider, the providers whose catalog answered, every advertised model, and
 * the endpoints the runtime reports. Unknown endpoints are named as unknown
 * rather than guessed; provider and model ids come from the live service, so
 * nothing here needs updating when a provider is added.
 *
 * @module dsh-cross-provider-subagents/failure
 */

import { normalizeRoutes, PROVIDER_TIMEOUT_MS, withinDeadline } from './routes.js'

/** Default tool names that delegate to a child LLM. */
const SUBAGENT_TOOL_NAMES = new Set(['subagent', 'subagent_fork', 'list_subagent_models', 'delegate'])

/** Failure codes that name a provider, model, or route problem. */
const ROUTE_FAILURE_CODES = new Set([
  'INVALID_CATALOG',
  'INVALID_CONFIG',
  'INVALID_CREDENTIAL',
  'INVALID_MODEL_CONTEXT',
  'INVALID_MODEL_INFO',
  'INVALID_MODEL_MAX_TOKENS',
  'INVALID_MODEL_REASONING',
  'LLM_PROVIDER_NOT_FOUND',
  'MISSING_CREDENTIAL',
  'MODEL_ROUTE_NOT_ALLOWED',
  'MODEL_SELECTION_DISABLED',
  'MODEL_UNAVAILABLE',
  'MODEL_UNSUPPORTED',
  'NO_ADAPTER',
  'PROVIDER_CHANGED',
  'UNKNOWN_MODEL',
  'UNSUPPORTED_REASONING_EFFORT',
])

/** Configuration keys that name an endpoint rather than any other URL. */
const ENDPOINT_KEY = /^(?:base_?url|api_?base(?:_?url)?|api_?url|endpoint|endpoints)$/i

/** Deepest provider-config path searched for endpoint keys. */
const MAX_ENDPOINT_DEPTH = 8

function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

function providerIds(listed) {
  return [...new Set(
    (Array.isArray(listed) ? listed : [])
      .map((entry) => entry?.id)
      .filter((id) => typeof id === 'string' && id.length > 0),
  )].sort()
}

function modelIdsOf(models) {
  return [...new Set(
    (Array.isArray(models) ? models : [])
      .map((model) => model?.id)
      .filter((id) => typeof id === 'string' && id.length > 0),
  )].sort()
}

/** Strip credentials from an endpoint URL before showing it in a tool error. */
function safeEndpoint(value) {
  const trimmed = value.trim()
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) return trimmed
  try {
    const url = new URL(trimmed)
    url.username = ''
    url.password = ''
    url.search = ''
    url.hash = ''
    return url.toString().replace(/\/$/, '')
  } catch {
    return '[redacted endpoint]'
  }
}

function resolveSettingsPath(value, path) {
  let current = value
  for (const key of path) {
    if (current === null || typeof current !== 'object') return undefined
    current = current[key]
  }
  return current
}

function endpointFields(value, path = [], depth = 0, found = []) {
  if (depth > MAX_ENDPOINT_DEPTH || value === null || typeof value !== 'object') return found
  if (Array.isArray(value)) {
    value.forEach((item, index) => endpointFields(item, [...path, String(index)], depth + 1, found))
    return found
  }
  for (const [key, child] of Object.entries(value)) {
    const childPath = [...path, key]
    if (ENDPOINT_KEY.test(key) && typeof child === 'string' && child.trim().length > 0) {
      found.push({ path: childPath.join('.'), value: safeEndpoint(child) })
    } else if (ENDPOINT_KEY.test(key) && Array.isArray(child)) {
      child.forEach((item, index) => {
        if (typeof item === 'string' && item.trim().length > 0) {
          found.push({ path: [...childPath, String(index)].join('.'), value: safeEndpoint(item) })
        } else {
          endpointFields(item, [...childPath, String(index)], depth + 1, found)
        }
      })
    } else if (typeof child === 'object' && child !== null) {
      endpointFields(child, childPath, depth + 1, found)
    }
  }
  return found
}

function describeSettings(settings) {
  if (typeof settings?.describe !== 'function') return new Map()
  try {
    const descriptors = settings.describe({ redactSecrets: true })
    return new Map(
      (Array.isArray(descriptors) ? descriptors : [])
        .filter((descriptor) => typeof descriptor?.ns === 'string')
        .map((descriptor) => [descriptor.ns, descriptor.value]),
    )
  } catch {
    return new Map()
  }
}

function configurableEntries(llm) {
  if (typeof llm?.listConfigurableProviders !== 'function') return new Map()
  try {
    const entries = llm.listConfigurableProviders()
    return new Map(
      (Array.isArray(entries) ? entries : [])
        .filter((entry) => typeof entry?.provider === 'string' && entry.provider.length > 0)
        .map((entry) => [entry.provider, entry]),
    )
  } catch {
    return new Map()
  }
}

function endpointInfo(provider, entries, settingsValues) {
  const entry = entries.get(provider)
  const configured = []
  if (typeof entry?.settingsNs === 'string') {
    const path = Array.isArray(entry.settingsPath) ? entry.settingsPath : []
    const value = resolveSettingsPath(settingsValues.get(entry.settingsNs), path)
    endpointFields(value, [], 0, configured)
  }
  const endpoint = { provider, configured }
  if (typeof entry?.defaultBaseURL === 'string' && entry.defaultBaseURL.length > 0) {
    endpoint.defaultBaseURL = entry.defaultBaseURL
  }
  const env = Array.isArray(entry?.baseURLEnv)
    ? entry.baseURLEnv.filter((name) => typeof name === 'string' && name.length > 0)
    : []
  if (env.length > 0) endpoint.baseURLEnv = env
  return endpoint
}

/**
 * Read the complete live provider/model/endpoint catalog for a failure message.
 * Never throws for a failing provider or missing endpoint metadata; only an
 * unusable `llm` service throws.
 * @param llm - the DSH `llm` service.
 * @param options - optional `settings` service and per-provider `timeoutMs`.
 * @returns `{ registered, valid, empty, failures, routes, endpoints, error? }`.
 */
export async function collectFailureCatalog(llm, { settings, timeoutMs = PROVIDER_TIMEOUT_MS } = {}) {
  if (llm === undefined || llm === null || typeof llm.listProviders !== 'function') {
    throw new TypeError('collectFailureCatalog requires the llm service with listProviders()')
  }
  let listed
  try {
    listed = await llm.listProviders()
  } catch (error) {
    return {
      error: messageOf(error),
      registered: [],
      valid: [],
      empty: [],
      failures: [],
      routes: [],
      endpoints: [],
    }
  }
  const registered = providerIds(listed)
  const valid = []
  const empty = []
  const failures = []
  const candidates = []
  for (const provider of registered) {
    let models
    try {
      if (typeof llm.listModels !== 'function') throw new TypeError('llm service has no listModels()')
      models = await withinDeadline(llm.listModels(provider), timeoutMs, provider)
    } catch (error) {
      failures.push({ provider, error })
      continue
    }
    const modelIds = modelIdsOf(models)
    if (modelIds.length === 0) {
      empty.push(provider)
      continue
    }
    valid.push(provider)
    for (const model of modelIds) candidates.push({ provider, model })
  }
  const entries = configurableEntries(llm)
  const settingsValues = describeSettings(settings)
  return {
    registered,
    valid,
    empty,
    failures,
    routes: normalizeRoutes(candidates, { limit: Number.MAX_SAFE_INTEGER }),
    endpoints: registered.map((provider) => endpointInfo(provider, entries, settingsValues)),
  }
}

function endpointLine(endpoint) {
  const parts = []
  if (endpoint.configured.length > 0) {
    parts.push(`configured ${endpoint.configured.map((field) => `${field.path}=${field.value}`).join(', ')}`)
  }
  if (endpoint.defaultBaseURL !== undefined) parts.push(`adapter default ${endpoint.defaultBaseURL}`)
  if (endpoint.baseURLEnv !== undefined) parts.push(`endpoint env ${endpoint.baseURLEnv.join(', ')}`)
  return `  ${endpoint.provider}: ${parts.length > 0 ? parts.join('; ') : 'no endpoint reported by the adapter'}`
}

/** Max model ids printed per provider in a failure dump before truncating. */
const MAX_MODELS_PER_PROVIDER = 20

/** Text markers for route/model errors that omit a structured failure code. */
const ROUTE_ERROR_TEXT = /\b(?:provider|model|route|catalog|reasoning effort)\b|not allowed|selection is disabled|supplied together/i

function normalizeProviderId(id) {
  return id.toLowerCase().replace(/[^a-z0-9]/g, '')
}

function suggestProvider(name, registered) {
  const target = normalizeProviderId(name)
  if (!target) return undefined
  return registered.find((id) => id !== name && normalizeProviderId(id) === target)
}

/** One-line actionable hint for common subagent route argument mistakes. */
function routeHintFor(result, catalog, exec) {
  const text = [
    result?.error?.message,
    ...(Array.isArray(result?.content) ? result.content.map((part) => part?.text) : []),
  ].filter((part) => typeof part === 'string').join('\n')
  const args = exec?.arguments ?? exec?.args ?? {}
  const doubled = text.match(/route\s+"([^"/]+)\/\1\/([^"]+)"/i)
  if (doubled) {
    return `Hint: Remove the leading "${doubled[1]}/" from model — pass provider="${doubled[1]}" and model="${doubled[2]}".`
  }
  if (typeof args.provider === 'string' && typeof args.model === 'string' && args.model.startsWith(`${args.provider}/`)) {
    const bare = args.model.slice(args.provider.length + 1)
    return `Hint: Remove the leading "${args.provider}/" from model — pass provider="${args.provider}" and model="${bare}".`
  }
  if (/reasoning_effort.*(?:requires|supplied|together|without)/i.test(text)
    || (args.reasoning_effort !== undefined && (args.provider === undefined || args.model === undefined))) {
    return 'Hint: Pass provider and model together with reasoning_effort, or omit reasoning_effort to inherit the model default.'
  }
  const code = result?.error?.info?.code
  if (code === 'UNSUPPORTED_REASONING_EFFORT' || /unsupported reasoning effort/i.test(text)) {
    return 'Hint: Omit reasoning_effort or choose a reasoning effort supported by that model.'
  }
  if (/provider and model must be supplied together/i.test(text)) {
    return 'Hint: Pass both provider and model from list_subagent_models, or omit both to inherit the parent route.'
  }
  const missingProvider = text.match(/no (?:DSH )?provider\s+"([^"]+)"/i)
    ?? text.match(/unknown provider\s+"([^"]+)"/i)
  if (missingProvider && Array.isArray(catalog?.registered)) {
    const match = suggestProvider(missingProvider[1], catalog.registered)
    if (match !== undefined) {
      return `Hint: Did you mean provider "${match}"?`
    }
  }
  return undefined
}

/**
 * Render one collected failure catalog as model-facing text.
 * @param catalog - result of {@link collectFailureCatalog}.
 * @returns plain text sections for providers, models, and endpoints.
 */
export function formatFailureCatalog(catalog) {
  const lines = []
  if (catalog.error !== undefined) lines.push(`Catalog unavailable: ${catalog.error}`)
  lines.push(`Registered providers: ${catalog.registered.length > 0 ? catalog.registered.join(', ') : '(none)'}`)
  lines.push(`Valid providers: ${catalog.valid.length > 0 ? catalog.valid.join(', ') : '(none)'}`)
  if (catalog.failures.length > 0) {
    lines.push(`Unavailable providers: ${catalog.failures
      .map((failure) => `${failure.provider} (${messageOf(failure.error)})`)
      .join(', ')}`)
  }
  if (catalog.empty.length > 0) {
    lines.push(`Providers with no advertised models: ${catalog.empty.join(', ')}`)
  }
  lines.push('Available models:')
  if (catalog.routes.length === 0) {
    lines.push('  (none)')
  } else {
    const byProvider = new Map()
    for (const route of catalog.routes) {
      const models = byProvider.get(route.provider) ?? []
      models.push(route.model)
      byProvider.set(route.provider, models)
    }
    for (const [provider, models] of byProvider) {
      if (models.length > MAX_MODELS_PER_PROVIDER) {
        const shown = models.slice(0, MAX_MODELS_PER_PROVIDER).join(', ')
        const hidden = models.length - MAX_MODELS_PER_PROVIDER
        lines.push(`  ${provider}: ${shown} (+${hidden} more; call list_subagent_models)`)
      } else {
        lines.push(`  ${provider}: ${models.join(', ')}`)
      }
    }
  }
  lines.push('Valid endpoints:')
  if (catalog.endpoints.length === 0) {
    lines.push('  (none)')
  } else {
    for (const endpoint of catalog.endpoints) lines.push(endpointLine(endpoint))
  }
  return lines.join('\n')
}

function isRelevantFailure(exec, result) {
  if (result?.isError !== true) return false
  const code = result.error?.info?.code
  if (typeof code === 'string' && ROUTE_FAILURE_CODES.has(code)) return true
  if (!SUBAGENT_TOOL_NAMES.has(exec?.name)) return false
  const text = [
    result.error?.message,
    ...(Array.isArray(result.content) ? result.content.map((part) => part?.text) : []),
  ].filter((part) => typeof part === 'string').join('\n')
  return ROUTE_ERROR_TEXT.test(text)
}

/**
 * Append the live failure catalog to failed subagent route calls and route
 * error codes, preserving the original failure and any downstream decision.
 * @param ctx - host plugin context carrying `on` and `get('settings')`.
 * @param options - `llm`, optional `logger`, `settings`, and `timeoutMs`.
 * @returns disposer for the listener.
 */
export function installFailureCatalog(ctx, { llm, logger, settings, timeoutMs } = {}) {
  if (typeof ctx?.on !== 'function') return () => {}
  const listener = async (exec, result, next) => {
    const decision = await next()
    if (decision?.kind !== 'accept' || !isRelevantFailure(exec, result)) return decision
    let catalog
    try {
      const resolvedSettings = settings ?? (typeof ctx.get === 'function' ? ctx.get('settings') : undefined)
      catalog = await collectFailureCatalog(llm, { settings: resolvedSettings, timeoutMs })
    } catch (error) {
      logger?.warn?.(`cross-provider-subagents: could not list providers and models for the failure`
        + ` catalog: ${messageOf(error)}`)
      return decision
    }
    const content = Array.isArray(decision.content)
      ? decision.content
      : Array.isArray(result?.content) ? result.content : []
    const hint = routeHintFor(result, catalog, exec)
    const appendix = hint === undefined ? formatFailureCatalog(catalog) : `${hint}\n${formatFailureCatalog(catalog)}`
    return {
      ...decision,
      content: [...content, { type: 'text', text: appendix }],
    }
  }
  const dispose = ctx.on('tools/post-execute', listener)
  return typeof dispose === 'function' ? dispose : () => {}
}
