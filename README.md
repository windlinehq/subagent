# @windline/subagent

`windline-subagent` provides one `tools@1` tool named `subagent`. It starts a fresh child session in the calling session's project and immediately returns `sessionId`, `runId` and `queued` as JSON.

When the child's initial run finishes, Agent sends its final text or failure details to the parent as an untrusted internal message. A busy parent stops its current turn and starts a new one with that message. An idle parent wakes up automatically. Cancelled runs and later conversations in the child session leave the parent alone.

Only `prompt` is required. Give the child enough context to work without the parent transcript. For example, to choose a model explicitly, use a provider and model ID from your Windline installation.

```json
{
  "prompt": "Review the parser for missing test cases and list them.",
  "title": "Parser review",
  "provider": "windline-codex",
  "model": "gpt-5.4",
  "effort": "high",
  "fast": true
}
```

Supply `provider` and `model` together. With neither, Agent uses the project default or its own default. Set `effort` and `fast` only with an explicit model. The tool checks the selection against Agent's model catalog before creating the session. Reasoning effort can be `low`, `medium`, `high`, `xhigh` or `max` where supported.

Agent supplies the parent session, active run and project. The child has the same owner and starts with manual approvals. If Agent creates the child but rejects its first message, the error includes the child ID so you can find it before retrying.

## Install

Use a Windline home with an inference provider and a version of Agent that supports child run completion via `backgroundJobId`. From this directory with a sibling Core checkout, install the plugin and create its service account once.

```sh
export WINDLINE_HOME="${WINDLINE_HOME:?Set WINDLINE_HOME to the intended home}"
bun ../core/bin/windline.ts plugin install --local "$PWD" --copy
bun ../core/bin/windline.ts user create windline-subagent-service
bun ../core/bin/windline.ts principal attach plugin:windline-subagent windline-subagent-service
bun ../core/bin/windline.ts permission grant windline-subagent-service \
  agent.subagents.spawn inference.models.read inference.run
```

Agent checks the service account for permission to spawn, read the model catalog and run child inference. If you enable harness-native tools, review whether the account also needs `inference.native_tools.use`. If Agent uses an `exposedTools` allowlist, include `windline-subagent/subagent`. Restart Windline to load the plugin.

## Development

With sibling `core` and `agent` checkouts and their dependencies installed, run `bun install`, `bun run typecheck` and `bun test`. The integration test runs Core and Agent in a temporary home with a local inference stub.
