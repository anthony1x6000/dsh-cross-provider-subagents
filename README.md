# dsh-cross-provider-subagents

A DeepSeek Harness (DSH) bundle that lets a session launch subagents on every
model every registered provider serves — Command Code, opencode-go, Claude Code
and any other installed LLM route, from any parent, at any delegation depth —
with no hand-written allowlist anywhere.

```
Error: child LLM route "commandcode/claude-haiku-5-5" is not allowed by the current subagent model selection setting
```

## Why that error exists

Explicit subagent model selection (`subagent`'s `provider`/`model` fields and
`list_subagent_models`) reads the Host `subagentModelSelection` service at each
delegation. DSH's own provider of that service,
`subagent-model-selection-settings`, returns a hand-written route list
(`allowedModels`); when it is disabled it returns `undefined`, which restricts
explicit selection to the parent route — so only the parent provider's own
models work, and a new model or provider stays unusable until someone edits the
list or switches the parent.

Older DSH releases (before 0.2.2-rc.3) instead recorded one
`subagent/model-selection-policy` event on each Session at creation and ignored
every later widening. This bundle covers both mechanisms.

## What this plugin does

It removes the list. The host row asks the live LLM runtime which providers and
models it serves right now:

```js
llm.listProviders()                     // every registered route
await llm.listModels(provider.id)       // every model that route serves today
```

On current DSH it provides the Host `subagentModelSelection` service itself
(`allowedRoutes()` returns the whole live catalog; `defaultRoute()` inherits the
parent). The route list refreshes on `llm/adapters-updated` and
`llm/models-updated`, so a provider or model that appears after boot becomes
selectable without a restart, and an edit reaches every running, restored, and
child Session. If no catalog can be read, `allowedRoutes()` returns `undefined`
so children inherit the parent route instead of failing with an empty allowlist.

The bundle patch disables the built-in `subagent-model-selection-settings` row
outright (`disabled: true`): left mounted, that row would claim
`subagentModelSelection` and shadow this plugin's live service. A profile-layer
override wins over the bundle patch, so remove or disable any profile row for
`subagent-model-selection-settings`. The Subagent settings card in the Web UI
disappears with the row; selection is catalog-driven now.

On older DSH it also keeps recording the live catalog as the legacy
`subagent/model-selection-policy` event on each new top-level Session, first on
`agent/created`, so subagent Sessions inherit it at every delegation depth.

Nothing here names a provider or a model: a route added to the Harness later is
picked up without touching this bundle.

## Rule sent to agents

The same row contributes a system-prompt section beside the subagent delegation
instructions. It tells every parent and child to use only the routes currently
offered to it — the exact `provider`/`model` pairs from `list_subagent_models`
or the parent's current route — and never to add, enable, alias, or reconfigure
a model under another provider, or edit provider visibility or profile model
configuration, to make a requested route selectable. If the requested model or
provider is unavailable, the agent must tell the user it is unavailable and let
the user decide; it configures one only when the user explicitly asks.

## Install

```sh
dsh plugin --profile web add "github:anthony1x6000/dsh-cross-provider-subagents#main"
```

If your profile or home patch still carries a `subagent-model-selection-settings`
row with `allowedModels`, delete it: it would re-enable the built-in service and
hide the live one.

## Sessions that already recorded a policy (older DSH only)

Current DSH ignores `subagent/model-selection-policy` (the event is log-only),
so existing Sessions need no rewrite. On older DSH a Session keeps the policy it
recorded; rewrite such a log offline, with the Harness stopped:

```sh
node scripts/migrate-session-policy.mjs \
  --session ~/.dsh/sessions/--home-virt-Projects-foo--/session-<id> \
  --routes opencode-go/deepseek-v4.1-flash,opencode-go/glm-5.3,claude-code/opus,claude-code/sonnet \
  --write
```

The command is offline on purpose: it is a stored-log editor, not a Harness
plugin, so it cannot ask the runtime which routes exist. Two other route
sources avoid typing a list:

```sh
# The policy of a Session created AFTER the plugin was installed IS the live
# catalog, so copy it instead of enumerating models by hand:
node scripts/migrate-session-policy.mjs --root ~/.dsh/sessions \
  --routes-from ~/.dsh/sessions/<project>/session-<fresh-id> --write

# Or name them yourself, from a JSON array of { "provider": "...", "model": "..." }
node scripts/migrate-session-policy.mjs --session <log> --routes-file routes.json --write
```

Dry run is the default; only `--write` touches the file. `--root <sessions-dir>`
visits every log beneath a root, and logs that already carry the same routes are
reported `unchanged` without a write.

### What it refuses, and why that matters

The rewrite preserves the log's physical layout, because DSH's reader enforces
it:

- **Frame 0 is the header line and nothing else.** The reader requires the first
  Zstandard frame to decompress to exactly one newline-terminated header line
  (`first frame is not exactly one header line`). Compressing the whole log into
  one frame makes DSH drop the Session from every listing — and prune it from
  the workspace registry — so the command rejects any log whose frame 0 is not
  already exactly the header.
- **Everything else is byte-identical.** Only the policy line's `allowedModels`
  value changes. Every other event line, in order, is copied unchanged, and the
  result is decoded again and compared before the file is replaced.
- **Sequence numbers stay contiguous**, so the log still folds.
- **One policy event only.** Two of them need a human decision, so the command
  refuses instead of picking one.
- **No live writer.** DSH holds an exclusive `flock` on `session.lock` while it
  owns a session; a non-blocking acquisition failing means a live writer owns
  the log and the rewrite waits (`--force` overrides, and a leftover lock file
  from a stopped Harness is not a live writer).

The write is a backup copy plus an atomic rename with the original permission
bits, so a failed run leaves the original log in place.

## Configuration

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `true` | Provide the live selection service, contribute the agent rule (and seed legacy Sessions). |
| `limit` | `256` | Maximum routes the selection service / Session policy may carry. |

```yaml
- id: cross-provider-subagents
  name: 'dsh-cross-provider-subagents'
  config:
    enabled: true
    limit: 256
```

## Limits

- A provider whose model catalog cannot be read at boot is omitted from the
  selection list and named in the warning log; it joins on the next catalog
  event that can be read (usually the next refresh).
- `limit` caps the combined catalog across all providers (256 by default). A
  large provider such as Command Code with 113+ models plus several others can
  approach it; raise `limit` if a route you expect is missing.
- `listModels` reflects what each provider advertises to pickers. A model a
  provider hides from its picker (for example a Command Code model filtered by
  the account's plan, or `visibleModels` narrowing the route) is not in the
  allowlist; widen the provider's own picker config to expose it.
- Model ids are whatever the providers advertise. Claude Code serves its stable
  aliases (`sonnet`, `opus`, `haiku`, `fable`) plus whatever its own model
  discovery reports.

## Failure diagnostics

When a `subagent`, `subagent_fork`, or `list_subagent_models` call fails — and
for any tool failure carrying a provider/model route error code — the error
keeps its original message and code and gains the live LLM catalog:
- every registered provider and the valid subset whose model catalog answered;
- every model each valid provider currently advertises (not capped by `limit`);
- the endpoints reported by the runtime: configured endpoint fields from the
  provider's settings, the adapter's default endpoint, and endpoint
  environment-variable names. An adapter that reports no endpoint is listed as
  "no endpoint reported by the adapter" rather than filled in with a guess.

The catalog read reuses the same per-provider timeout as route discovery, so a
hung provider shows up as unavailable instead of blocking the failed call. A
catalog read that cannot run at all is reported as unavailable and leaves the
original tool failure unchanged.

## Tests

```sh
node --test test/config.test.mjs test/routes.test.mjs test/seed.test.mjs \
  test/apply.test.mjs test/live-service.test.mjs test/failure-catalog.test.mjs \
  test/migrate.test.mjs test/manifest.test.mjs
```

## License

MIT
