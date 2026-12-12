# Changelog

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
