# dsh-opencode-go-subagents

A DeepSeek Harness (DSH) bundle that lets a session launch subagents on every
model every registered provider serves — opencode-go and Claude Code in both
directions, at any delegation depth — with no hand-written allowlist anywhere.

```
Error: child LLM route "opencode-go/glm-5.3" is not allowed for this Session
```

## Why that error exists

Explicit subagent model selection is governed by a per-session policy. When a
top-level session is created, DSH appends one
`subagent/model-selection-policy` event to the session log, and every later
`subagent` launch and `list_subagent_models` call is checked against it.

Two properties of that record matter:

- **It is frozen at creation.** The projection that reads it keeps the FIRST
  event it sees and ignores every later one. Appending a wider policy later
  never helps: the Session keeps what it recorded.
- **DSH's own row records a hand-written list.** `subagent-model-selection-settings`
  is configured with static `provider`/`model` ids, so the policy can only name
  models that existed when the profile was written.

Together that means every model a route starts serving — a new Claude model
under a new id, a new opencode-go catalog entry — is unusable for every Session
created before the profile edit, and already-created Sessions can never be
widened at all.

## What this plugin does

It removes the list. At boot the host row asks the live LLM runtime which
providers and models it serves right now:

```js
llm.listProviders()                     // every registered route
await llm.listModels(provider.id)       // every model that route serves today
```

That whole catalog is recorded on each new top-level Session, in the same
`agent/created` moment DSH uses, before DSH's own (now disabled) static append
can win the first-event projection. Subagent Sessions inherit the parent policy,
so the grant reaches every delegation depth. Nothing here names a provider or a
model: a route added to the Harness later is picked up without touching this
bundle.

The bundle patch therefore ships **no** `allowedModels` at all, and turns the
settings row off explicitly (`enabled: false`) — with `enabled: true` and an
empty list DSH would throw while creating a Session.

## Install

```sh
dsh plugin --profile web add "github:anthony1x6000/dsh-opencode-go-subagents#main"
```

A profile-layer entry for `subagent-model-selection-settings` wins over the
bundle patch. If your profile still sets `allowedModels`, delete that row: it is
at best redundant (the live seed records first) and at worst a stale list that
misleads the next reader.

## Sessions that already recorded a policy

New sessions are fixed by the plugin. Existing session logs are not: they hold
the policy they recorded, and the projection ignores anything appended later.
Rewrite such a log offline, with the Harness stopped:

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
| `enabled` | `true` | Record the live catalog on new Sessions. |
| `limit` | `256` | Maximum routes one Session policy may carry. |

```yaml
- id: opencode-go-subagents
  name: 'dsh-opencode-go-subagents'
  config:
    enabled: true
    limit: 256
```

## Limits

- A provider that appears *after* boot in the same process is only picked up by
  the next Harness restart (the catalog is read once, at activation).
- A session created while no catalog could be read records no policy and can
  only delegate to its own route; the boot log says so.
- Model ids are whatever the providers advertise. Claude Code serves its stable
  aliases (`sonnet`, `opus`, `haiku`, `fable`) plus whatever its own model
  discovery reports, all of which the dynamic seed covers.

## Tests

```sh
node --test test/config.test.mjs test/routes.test.mjs test/seed.test.mjs \
  test/apply.test.mjs test/migrate.test.mjs test/manifest.test.mjs
```

## License

MIT
