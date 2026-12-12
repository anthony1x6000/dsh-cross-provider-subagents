/**
 * Host half of the OpenCode Go subagent-models bundle.
 *
 * The bundle patch (`cordis.patch.yml`) is the fix: it points the
 * subagent model-selection settings at every model the shipped opencode-go
 * route serves, so a parent session can launch subagents on any of them
 * instead of only the one route a restrictive allowlist happened to name.
 * (Session policies are recorded when a session starts and never widen
 * afterwards, so this takes effect in new sessions.)
 *
 * This row is the boot-time check for the other half of the problem. An
 * allowed route still cannot launch when the `llm-pi-ai` route does not
 * serve the model — a pinned `models:` list missing the id, or, for
 * `muse-ember-1.1-free`, a pi-ai catalog that predates the model and has
 * not been described by `dsh-llm-custom-models`. The check logs each gap
 * with its remedy and otherwise confirms the count that can launch.
 *
 * Never throws: a failed check is one log line, not a broken Harness.
 *
 * @module dsh-opencode-go-subagents
 */

import { missingModels, normalizeConfig } from './lib/validate.js'

export const name = 'opencode-go-subagents'

/** Needs the live LLM runtime to ask which models the route serves. */
export const inject = ['llm']

/**
 * Boot-check the cross direction (opencode-go -> claude-code): the patch
 * allows claude-code aliases as children, which only launches when the
 * claude-driver route is registered and serves them. Best-effort: its own
 * failure is one warning, never a reason to skip the primary check.
 */
async function checkCrossProvider(logger, llm, crossProvider, crossModels) {
  try {
    const registered = llm.listProviders().some((candidate) => candidate.id === crossProvider)
    if (!registered) {
      logger?.warn?.(
        `opencode-go-subagents: cross provider "${crossProvider}" is not registered;`
        + ` ${crossProvider}/${crossModels.join(`, ${crossProvider}/`)} children cannot launch.`
        + ` Install dsh-claude-driver to enable opencode-go -> Claude subagents.`,
      )
      return
    }
    const served = await llm.listModels(crossProvider)
    const missing = missingModels(served.map((model) => model.id), crossModels)
    for (const model of missing) {
      logger?.warn?.(
        `opencode-go-subagents: ${crossProvider}/${model} is allowed for subagents but the route does not serve it`
        + `. Subagent launches on it will fail until then.`,
      )
    }
    if (missing.length === 0) {
      logger?.info?.(
        `opencode-go-subagents: cross provider ${crossProvider} serves ${crossModels.length} of ${crossModels.length}`
        + ` allowed subagent model(s) (${crossModels.map((model) => `${crossProvider}/${model}`).join(', ')})`,
      )
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    logger?.warn?.(`opencode-go-subagents: cross-provider check failed: ${message}`)
  }
}

/**
 * Check the configured provider's served models against the allowed list.
 * @param ctx - Host plugin context.
 * @param config - this row's config: `provider` and `models`.
 */
export async function apply(ctx, config = {}) {
  const logger = ctx.logger
  const { provider, models, crossProvider, crossModels } = normalizeConfig(config)
  try {
    const llm = ctx.get('llm')
    if (llm === undefined) {
      logger?.warn?.(`opencode-go-subagents: no llm service; cannot check ${provider} subagent models`)
      return
    }
    await checkCrossProvider(logger, llm, crossProvider, crossModels)
    const registered = llm.listProviders().some((candidate) => candidate.id === provider)
    if (!registered) {
      logger?.warn?.(
        `opencode-go-subagents: provider "${provider}" is not registered;`
        + ` subagents cannot launch on it. Configure the route in llm-pi-ai first.`,
      )
      return
    }
    const served = await llm.listModels(provider)
    const missing = missingModels(served.map((model) => model.id), models)
    for (const model of missing) {
      logger?.warn?.(
        `opencode-go-subagents: ${provider}/${model} is allowed for subagents but the route does not serve it`
        + (model === 'muse-ember-1.1-free'
          ? '; the installed pi-ai catalog does not describe it — install dsh-llm-custom-models'
          : '; add it to the route\'s models list in llm-pi-ai')
        + `. Subagent launches on it will fail until then.`,
      )
    }
    if (missing.length === 0) {
      logger?.info?.(
        `opencode-go-subagents: ${models.length} of ${models.length} allowed subagent model(s) served by ${provider}`
        + ` (${models.join(', ')})`,
      )
    } else {
      logger?.info?.(
        `opencode-go-subagents: ${models.length - missing.length} of ${models.length} allowed subagent model(s)`
        + ` served by ${provider} (${models.filter((model) => !missing.includes(model)).join(', ')})`,
      )
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    logger?.error?.(`opencode-go-subagents: boot check failed: ${message}`)
  }
}
