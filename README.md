# dsh-opencode-go-subagents

A DeepSeek Harness (DSH) bundle that lets a session launch subagents on every
model its `opencode-go` route serves — not just the one route the subagent
allowlist happened to name.

```
Error: child LLM route "opencode-go/glm-5.3" is not allowed for this Session
```

## Why that error exists

Explicit subagent model selection is governed by a per-session allowlist. When
a top-level session starts, the subagent model-selection settings record the
allowed `provider`/`model` routes into the session log, and every later
`subagent` / `delegate` launch and `list_subagent_models` call is checked
against that record. If the list names only `opencode-go/deepseek-v4.1-flash`:

- `list_subagent_models` for `opencode-go` shows only that model, even when the
  route also serves `glm-5.3`, `hy4-flash`, and the rest;
- launching with any other route — including the correct id behind a display
  name, such as `muse-ember-1.1-free` for the model shown as "emberfree" —
  is refused with `is not allowed for this Session`.

Nothing is wrong with the route or the catalog (beyond the one gap below):
the same models work as main models. The allowlist is simply narrower than
the route.

## What this plugin does

The bundle patch replaces the `subagent-model-selection-settings`
row's config wholesale (loader patches never deep-merge a `config`) with
model selection enabled and every model on the shipped opencode-go route
allowed:

| Provider | Model |
|---|---|
| `opencode-go` | `muse-ember-1.1-free` |
| `opencode-go` | `deepseek-v4.1-flash` |
| `opencode-go` | `glm-5.3` |
| `opencode-go` | `hy4-flash` |
| `opencode-go` | `muse-spark-1.3-contributor` |
| `claude-code` | `sonnet` |
| `claude-code` | `opus` |
| `claude-code` | `haiku` |
| `claude-code` | `fable` |

The `claude-code` rows are the cross direction: an opencode-go parent (Ember,
DeepSeek, …) can launch Claude children — e.g. `subagent` with
`provider: "claude-code"`, `model: "sonnet"` — instead of failing with
`is not allowed for this Session`. They need the
[dsh-claude-driver](https://github.com/anthony1x6000/dsh-claude-driver) route
registered; the host row boot-checks that too and warns when it is missing.
The mirror direction (Claude parent → every opencode-go model) is seeded by
dsh-claude-driver's own policy backfill.

A new session then records that full list: `list_subagent_models` shows all
of them, and launches on any of them pass the policy check and go to the route's
normal preflight.

The bundle also inserts one small host row, `opencode-go-subagents`, which at
boot asks the live route which models it actually serves and logs a warning
for every allowed model it does not — with the remedy. That catches the two
ways an allowed launch can still fail:

- **Route pin:** your `llm-pi-ai` `opencode-go` route pins `models:` and the
  id is not in the list. Add it there.
- **Catalog gap:** `muse-ember-1.1-free` is not in the installed pi-ai
  catalog, so `llm-pi-ai` refuses it with `needs an api` until
  [dsh-llm-custom-models](https://github.com/anthony1x6000/dsh-llm-custom-models)
  describes it. Install that bundle too:

  ```sh
  dsh plugin --profile web add github:anthony1x6000/dsh-llm-custom-models#main
  ```

When everything is served, the log line reads
`opencode-go-subagents: 5 of 5 allowed subagent model(s) served by opencode-go (…)`.

## Install

From the Harness **Plugins** page, choose **Add plugin**, and either point it
at a local checkout or install the published bundle:

```sh
dsh plugin --profile web add github:anthony1x6000/dsh-opencode-go-subagents#main
```

Then **restart DSH** so the patch composes, and start a **new session** —
see the limitation below. In the new session, `list_subagent_models` with
provider `opencode-go` lists all five models, and e.g.
`subagent` with `provider: "opencode-go"`, `model: "glm-5.3"` launches.

## Limitations

- **New sessions only.** The allowlist is recorded into a session when it
  starts and the projection keeps the first record; a session that recorded a
  narrower list stays narrow forever. Restarting DSH does not widen existing
  sessions — start a new one. (A session with no recorded policy at all is
  limited to its parent route, which this bundle's patch also fixes for new
  sessions by enabling selection with the full list.)
- **A profile-layer entry for the same row wins.** If your profile patch
  already sets `config.allowedModels` on
  `subagent-model-selection-settings` (for example via
  **Settings → Subagent**), that later layer replaces this bundle's config
  wholesale. Extend that list to the models above — or delete the entry and
  let this bundle supply it. This bundle intentionally does not reach into
  your profile layer or override an allowlist you set yourself.
- **Allowed is not served.** The patch grants the policy side only. A model
  the route does not serve (missing route pin, missing catalog description)
  still fails at launch preflight; the host row's boot warnings name those.
- **Display names are not ids.** "emberfree" is the display name of
  `muse-ember-1.1-free`. Launch calls need the exact model id, with
  `provider` and `model` supplied together.
- **Fixed default list.** The five routes match a pinned opencode-go route
  serving those models. To allow a different set, override the settings row
  in your profile patch (and adjust this row's `config.models` so the boot
  check compares against the same list).

## Configure

The host row checks `provider` (default `opencode-go`) against `models`
(default the five ids above), and the cross direction `crossProvider`
(default `claude-code`) against `crossModels` (default the four aliases).
All live in the row's `config` in your profile patch targeted at
`opencode-go-subagents`; unusable or absent values fall back to the defaults,
so a pre-cross `{provider, models}` row keeps working. The allowlist itself
is the settings row's config, as above — keep the lists in sync if you
change either.

## Uninstall

Remove the bundle on the **Plugins** page, then restart. Sessions started
while it was installed keep the policy they recorded.

## Development

```sh
npm test
```

`node --test test/*.test.mjs` runs the same suite. The tests pin the patch's
allowlist to the host check's defaults (they must not drift apart) and
exercise the boot check against fake route responses, including the
muse-ember catalog-gap warning.
