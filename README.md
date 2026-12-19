# @windline/subagent

`windline-subagent` provides four `tools@1` tools. Use `subagent` to start a child session, `message_subagent` to continue the conversation, `list_subagents` to check progress and `read_subagent` to read the transcript.

Starting or messaging a child immediately returns `sessionId`, `runId` and `queued` as JSON. When the run finishes, Agent sends the child's final text or failure details to the parent as an untrusted internal message. A busy parent stops its current turn and starts a new one with that message. An idle parent wakes up automatically. Cancelled runs and messages sent directly by the user in the child session leave the parent alone.

## Start a child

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

## Message a child

Pass the returned `sessionId` to `message_subagent`. The child keeps its history and model. You can send a follow-up while it works or after it replies.

```json
{
  "sessionId": "<child session ID>",
  "message": "Add tests for the two cases you found."
}
```

By default, the message queues behind ongoing work. Set `"delivery": "interrupt"` to stop the current child turn and start the new one immediately. Only the parent can use this tool to message its own active subagents in the same project.

## Check progress

Call `list_subagents` with `{}` to get the newest 25 direct children spawned by this provider for the current session, owner and project. Each entry includes the child session ID, status, queue count and, when available, title, effective model, active run ID and last run details. Pass `nextCursor` back as `cursor` to continue.

Status can be `idle`, `queued`, `running`, `waiting` for user input or approval, `compacting`, `completed`, `failed`, `cancelled` or `archived`. Archived children remain readable.

## Read a child

Call `read_subagent` with a child ID from the list or spawn result.

```json
{
  "sessionId": "<child session ID>",
  "limit": 20
}
```

The response includes current status and the latest 20 saved messages by default, in chronological order. Messages include user and assistant text, tool calls, tool results and attachment metadata. Agent applies context transforms and omits reverted messages, private reasoning and image bytes. In-progress text appears once Agent saves it.

Pass `nextBeforeSeq` as `beforeSeq` to page backward. To read from the beginning, set `afterSeq` to `0` and continue with `nextAfterSeq`. To check for updates, set `afterSeq` to the last message's `seq`. Use one direction per call. Both read-only tools accept a `limit` from 1 to 100 and leave the child's work uninterrupted.

## Install

Use a Windline home with an inference provider and a version of Agent that supports `listSubagents` and `readSubagent`. From this directory with a sibling Core checkout, install the plugin and create its service account once.

```sh
export WINDLINE_HOME="${WINDLINE_HOME:?Set WINDLINE_HOME to the intended home}"
bun ../core/bin/windline.ts plugin install --local "$PWD" --copy
bun ../core/bin/windline.ts user create windline-subagent-service
bun ../core/bin/windline.ts principal attach plugin:windline-subagent windline-subagent-service
bun ../core/bin/windline.ts permission grant windline-subagent-service \
  agent.subagents.spawn inference.models.read inference.run
```

Agent uses the existing `agent.subagents.spawn` grant for inspection and verifies the active parent run. If you enable harness-native tools, review whether the account also needs `inference.native_tools.use`. If Agent uses an `exposedTools` allowlist, include `windline-subagent/subagent`, `windline-subagent/message_subagent`, `windline-subagent/list_subagents` and `windline-subagent/read_subagent`. Restart Windline to load the plugin.

## Development

With sibling `core` and `agent` checkouts and their dependencies installed, run `bun install`, `bun run typecheck` and `bun test`. The integration test runs Core and Agent in a temporary home with a local inference stub.
