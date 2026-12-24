# Changelog

## 1.6.1

- **Failed children no longer hang their parent.** A child whose turn errored with
  step input still queued (such as a background-job notice) never settled. That
  input is now dropped, so the parent's call returns the failure.

## 1.6.0

- **Failure catalog.** A failed `subagent`, `subagent_fork`, or
  `list_subagent_models` call (and any tool failure with a provider/model route
  error code) now appends the live LLM catalog to the error: every registered
  provider, the valid subset whose catalog answered, every advertised model for
  each valid provider, and the endpoints the runtime reports. Configured
  endpoints come from provider settings, the adapter's default endpoint and
  endpoint environment-variable names come from its configurable-provider
  directory entry, and an adapter that reports none is named as such rather
  than guessed. The original error message and code are preserved and the
  catalog read is bounded by the same per-provider timeout as route discovery.
  Endpoint credentials are stripped and secrets are never printed.

## 1.5.0

- **Agent-facing rule.** The row contributes a system-prompt section beside the
  subagent delegation guidance: use only the routes currently offered, never
  add, enable, alias, or reconfigure a model under another provider or edit
  provider/profile model configuration to make a route selectable, and when a
  requested model or provider is unavailable, tell the user and let them decide
  (configure only on an explicit request). The rule reaches every parent and
  child prompt whenever the row is enabled and the `systemPrompt` service is
  available, so a missing route cannot silently become a new provider edit.

## 1.4.0

- Rename the package and repository from `dsh-opencode-go-subagents` to
  `dsh-cross-provider-subagents`: the bundle serves every registered model
  provider, not only opencode-go, and the old name hid that. The plugin row id
  is now `cross-provider-subagents`, its route cache moves to
  `storages/cross-provider-subagents/routes.json`, and log prefixes use the new
  name.

## 1.3.0

- **Live Host selection service.** DSH >= 0.2.2-rc.3 reads
  `ctx.subagentModelSelection.allowedRoutes()` at every delegation and ignores
  the per-Session `subagent/model-selection-policy` event (it is log-only).
  The bundle patch still disabled the built-in `subagent-model-selection-settings`
  row only through `enabled: false`, which left that service mounted and
  returning `undefined` — so explicit child selection was limited to the parent
  route, and only the parent provider's model worked. The row is now disabled
  outright and this bundle provides `subagentModelSelection` itself, backed by
  every registered provider and every model `llm.listModels()` advertises,
  refreshed on `llm/adapters-updated` and `llm/models-updated`. Every provider
  can now be selected as a child from every other provider, in running,
  restored, and child Sessions, without a restart or per-Session rewrite.
- No catalog means selection is reported off (`allowedRoutes()` returns
  `undefined`) so children inherit the parent route instead of failing with an
  empty allowlist.
- The legacy Session-event seeding remains for older DSH releases that still
  read the recorded policy.
- Manifest: `engines.dsh` admits the 0.3.0 line.

## 1.2.0

- **No static model list.** The bundle patch no longer ships `allowedModels`;
  it turns the `subagent-model-selection-settings` row off and the host row
  records what the live LLM runtime actually serves (`llm.listProviders()` then
  `llm.listModels()` per provider, deduped, capped) on each new Session. It runs
  with `prepend` on `agent/created` and appends synchronously, so the live
  catalog is the first policy in the log and wins the projection that ignores
  every later one. Both delegation directions now work at any depth without
  naming a provider or model id; a route that appears later is picked up with no
  edit to this bundle.
- **Offline migration.** `scripts/migrate-session-policy.mjs` rewrites the
  policy of an existing session log in place. It preserves the physical framing
  DSH enforces — frame 0 decompresses to exactly one header line, the events
  follow in independently decodable ~128-line frames — and refuses a log whose
  sequence is not contiguous, that carries more than one policy event, or whose
  lock is held by a live writer. Backup plus atomic rename, original permission
  bits kept. `--routes-from <log>` copies the policy of a Session created after
  the fix — that policy is the live catalog — so no list is typed by hand.
- Boot diagnostics moved with the mechanism: instead of comparing a written list
  against the catalog, activation logs the routes it will record and names any
  provider whose catalog could not be read. `provider`, `models`,
  `crossProvider` and `crossModels` are gone from the row config.
- Tests: dynamic collection (including a provider this repo has never heard of),
  first-append ordering, subagent inheritance, refusal paths, and framing
  round-trips that fail on a single-frame log.

## 1.1.0

- Cross-model subagents both ways: the patch now also allows the
  `claude-code` aliases (`sonnet`, `opus`, `haiku`, `fable`) as children, so
  an opencode-go parent (e.g. Ember) can launch Sonnet instead of failing
  with `is not allowed for this Session` (session-ab9cce6c). The host row
  boot-checks the cross provider too (`crossProvider`/`crossModels` config,
  defaulted when absent — old `{provider, models}` rows keep working) and
  warns when it is not registered or does not serve an allowed alias.
  New sessions only: a Session keeps the first policy it recorded.

## 1.0.1

- Fix patch row id: `subagent-model-selection-settings` (the `include:`-prefixed id matched no row in current DSH, so the allowlist never applied).

## 1.0.0

- Initial release. Bundle patch enables subagent model selection on all five
  models of the shipped opencode-go route (`muse-ember-1.1-free`,
  `deepseek-v4.1-flash`, `glm-5.3`, `hy4-flash`, `muse-spark-1.3-contributor`)
  so launches stop failing with `is not allowed for this Session` when the
  recorded allowlist named only one route. Host row warns at boot when an
  allowed model is not served by the live route, including the
  `dsh-llm-custom-models` remedy for `muse-ember-1.1-free`.
