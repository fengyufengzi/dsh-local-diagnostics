# Acceptance test

This checklist verifies the published artifact, DSH profile composition, and model-facing report without weakening the plugin's privacy defaults.

## Automated profile matrix

Run the packed consumer and one real profile test locally:

```sh
corepack enable pnpm
corepack pnpm run build
corepack pnpm run test:package
DSH_VERSION=0.1.0-rc.7 corepack pnpm run test:profile
```

GitHub Actions runs the complete matrix:

- Node.js 22.19 with DSH `0.1.0-rc.6`;
- Node.js 22.19 with DSH `0.1.0-rc.7`;
- Node.js 26 with DSH `0.1.0-rc.7`.

The profile test packs the plugin, installs it through the real `dsh plugin` command into an isolated `DSH_HOME`, and asserts that `--dump-config` contains the `local-diagnostics` entry and its configured slow threshold.

## Manual Web smoke

Install the checkout into the same profile and `DSH_HOME` used to launch Web:

```sh
corepack pnpm run build
corepack enable pnpm
npx @deepseek-ai/dsh@0.1.0-rc.7 plugin --profile web add .
npx @deepseek-ai/dsh@0.1.0-rc.7 --profile web --dump-config
npx @deepseek-ai/dsh@0.1.0-rc.7 web
```

Start a new conversation, exercise at least one available tool, and ask the Agent:

```text
Call diagnostics_report with sort set to slowest and limit set to 10. Return the JSON unchanged.
```

Accept the result only when:

- `version` is `2` and `scope` is `session`;
- the earlier tool appears in `tools.byName` while `diagnostics_report` does not;
- `health`, latency buckets, approximate percentiles, failure rates, and concurrency fields are present;
- `tools.inFlight` returns to zero after completed calls;
- the serialized report contains no prompt text, tool arguments, result content, error messages, Session IDs, file paths, credentials, or model configuration.

The manual Web smoke was completed with DSH `0.1.0-rc.6` on 2026-08-19: the local checkout installed into the Web profile and the report returned `version: 2`, `scope: session`, all privacy flags set to `false`, and no Agent errors. The report tool was the only tool call, so `tools.calls` remained zero while the Session event aggregate included its `tool/call` event as designed.
