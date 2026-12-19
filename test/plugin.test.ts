import { afterEach, expect, test } from "bun:test";
import type { PluginContext, ToolInvocationRequest } from "@windline/sdk";
import plugin from "../src";

const tools = plugin.scopes["tools@1"];
const agent = { caller: "plugin:test-agent" };
const other = { caller: "plugin:other" };
const model = { provider: "test-provider", model: "worker" };
const request: ToolInvocationRequest = {
  name: "subagent", callId: "call", input: { prompt: "Do the task" },
  sessionId: "parent", projectId: "project", runId: "turn",
};

function setup(overrides: Record<string, () => unknown> = {}) {
  const calls: unknown[] = [];
  const methods: Record<string, () => unknown> = {
    listModels: () => [{ provider: model.provider, id: model.model, efforts: ["low"] }],
    createSession: () => ({ id: "child" }),
    sendMessage: () => ({ runId: "child-turn", queued: false }),
    ...overrides,
  };
  plugin.init({
    name: "windline-subagent",
    permissions: { check: () => ({ allowed: false }) },
    scopes: { providers: (ref: string) => ref === "agent@1" ? ["test-agent"] : [model.provider] },
    scope: () => ({
      async call(method: string, input: unknown) {
        calls.push([method, input]);
        return methods[method]!();
      },
    }),
  } as unknown as PluginContext);
  return calls;
}

afterEach(() => plugin.unload());

test("exposes one subagent tool with all actions and installed providers", async () => {
  setup();
  const spec = await tools.getTool(agent, "subagent");
  expect(spec).toMatchObject({ provider: "windline-subagent", idempotency: "non_idempotent" });
  expect(spec?.description).toContain(model.provider);
  expect(await tools.listTools(agent, { prefix: "sub" })).toEqual([spec!]);
  expect(await tools.listTools(agent)).toEqual([spec!]);
  expect(spec?.inputSchema).toMatchObject({
    properties: { action: { enum: ["spawn", "list", "read", "message", "stop"], default: "spawn" } },
  });
  expect(await tools.getTool(agent, "manage_subagent")).toBeNull();
  expect(await tools.listTools(agent, { names: ["other"] })).toEqual([]);
  expect(await tools.getTool(agent, "other")).toBeNull();
});

test("inspection rejects forged parents, conflicting page directions and unbounded limits", async () => {
  const calls = setup();
  for (const input of [{ limit: 101 }, { parentSessionId: "other" }, { parentRunId: "other" }]) {
    expect((await tools.invokeTool(agent, { ...request, input: { action: "list", ...input } })).errorCode).toBe("TOOL_INVALID_INPUT");
  }
  for (const input of [{}, { sessionId: " " }, { sessionId: "child", beforeSeq: 3, afterSeq: 0 },
    { sessionId: "child", includeReverted: true }, { sessionId: "child", limit: 0 }]) {
    expect((await tools.invokeTool(agent, { ...request, input: { action: "read", ...input } })).errorCode).toBe("TOOL_INVALID_INPUT");
  }
  expect(calls).toEqual([]);
});

test("stop uses only the invoking parent and registers no background job", async () => {
  const receipt = { sessionId: "child", cancelledRunId: "child-turn", droppedRunIds: [] };
  const calls = setup({ stopSubagent: () => receipt });
  for (const input of [
    {}, { action: "other" }, { action: "stop", sessionId: " " },
    { action: "stop", sessionId: "child", message: "continue" }, { action: "list", sessionId: "child" },
    { action: "read", sessionId: "child", delivery: "queue" },
  ]) {
    expect((await tools.invokeTool(agent, { ...request, input })).errorCode).toBe("TOOL_INVALID_INPUT");
  }
  for (const [input, field] of [[{ action: "stop" }, "sessionId"], [{ action: "message", sessionId: "child" }, "message"]] as const) {
    const error = await tools.invokeTool(agent, { ...request, input });
    expect(error.errorCode).toBe("TOOL_INVALID_INPUT");
    expect(error.content[0]).toMatchObject({ type: "text", text: expect.stringContaining(`'${field}'`) });
  }
  const result = await tools.invokeTool(agent, { ...request, input: { action: "stop", sessionId: "child" } });
  expect(result).toEqual({ content: [{ type: "text", text: JSON.stringify(receipt) }] });
  expect(calls).toEqual([["stopSubagent", { parentSessionId: "parent", parentRunId: "turn", sessionId: "child" }]]);
});

test("messages the existing session and registers the new run for completion", async () => {
  const calls = setup();
  const input = { action: "message", sessionId: "child", message: "Check this too" };
  const followup = { ...request, input, untrusted: true };
  const result = await tools.invokeTool(agent, followup);
  expect(result).toMatchObject({ backgroundJobId: "child-turn" });
  await tools.invokeTool(agent, { ...followup, callId: "redirect", input: { ...input, delivery: "interrupt" } });
  expect(calls).toEqual(["queue", "interrupt"].map(delivery => ["sendMessage", {
    sessionId: "child", parentRunId: "turn", untrusted: true, delivery, parts: [{ type: "text", text: input.message }],
  }]));
});

test("rejects blank, malformed and forged follow-ups before contacting Agent", async () => {
  const calls = setup();
  const valid = { action: "message", sessionId: "child", message: "Continue" };
  for (const input of [
    { action: "message", message: "x" }, { ...valid, message: " " }, { ...valid, sessionId: "" },
    { ...valid, parentRunId: "other" }, { ...valid, delivery: "invalid" }, { ...valid, model: "worker" },
  ]) {
    const result = await tools.invokeTool(agent, { ...request, input });
    expect(result.errorCode).toBe("TOOL_INVALID_INPUT");
  }
  expect(calls).toEqual([]);
});

test("uses project defaults and preserves untrusted input without forwarding user credentials", async () => {
  const calls = setup();
  const result = await tools.invokeTool(agent, { ...request, untrusted: true, ownerUserId: "owner" });
  expect(result.isError).toBeUndefined();
  expect(calls).toEqual([
    ["createSession", { projectId: "project", parentSessionId: "parent", parentRunId: "turn" }],
    ["sendMessage", {
      sessionId: "child", parentRunId: "turn", untrusted: true, parts: [{ type: "text", text: "Do the task" }],
    }],
  ]);
  expect((await tools.invokeTool(agent, request)).errorCode).toBe("TOOL_INVALID_INPUT");
  expect(calls).toHaveLength(2);
  expect(await tools.getToolRun(other, request.callId)).toBeNull();
  expect(await tools.listToolRuns(other)).toEqual([]);
  expect(await tools.listToolRuns(agent, { runId: "turn", status: "completed" })).toHaveLength(1);
});

test("rejects forged calls and missing parent context before dispatch", async () => {
  const calls = setup();
  expect((await tools.invokeTool(other, request)).errorCode).toBe("TOOL_PERMISSION_DENIED");
  expect((await tools.invokeTool(agent, { ...request, delegation: "proof" })).errorCode).toBe("TOOL_PERMISSION_DENIED");
  expect((await tools.invokeTool(agent, { ...request, runId: undefined })).errorCode).toBe("TOOL_INVALID_INPUT");
  expect(calls).toEqual([]);
});

test("bad inputs and unsupported settings never create a session", async () => {
  const calls = setup();
  const cases = [
    { action: "spawn" }, { action: "spawn", prompt: "x", sessionId: "child" },
    { action: "list", prompt: "x" }, { action: "stop", sessionId: "child", prompt: "x" },
    { action: "other", prompt: "x" }, { prompt: "x", sessionId: "child" },
    {}, { prompt: " " }, { prompt: "x", parentSessionId: "other" }, { prompt: "x", title: " " },
    { prompt: "x", model: "worker" }, { prompt: "x", provider: "test-provider" }, { prompt: "x", fast: true },
    { prompt: "x", ...model, model: "unknown" }, { prompt: "x", ...model, effort: "max" },
    { prompt: "x", ...model, fast: true },
  ];
  for (const [index, input] of cases.entries()) {
    const result = await tools.invokeTool(agent, { ...request, callId: String(index), input });
    expect(result.errorCode).toBe("TOOL_INVALID_INPUT");
  }
  expect(calls).toEqual(Array(3).fill(["listModels", { provider: model.provider }]));
});

test("preserves explicit fast false and reports the child ID if kickoff fails", async () => {
  const calls = setup({ sendMessage() { throw new Error("Parent stopped"); } });
  const result = await tools.invokeTool(agent, { ...request, input: { prompt: "x", ...model, fast: false } });
  expect(calls[1]).toMatchObject(["createSession", { model: { ...model, fast: false } }]);
  expect(result.errorCode).toBe("TOOL_EXECUTION_ERROR");
  expect(result.content[0]).toMatchObject({ text: expect.stringContaining("session child") });
});

test("only the caller can cancel a pending model lookup without a management grant", async () => {
  const calls = setup({ listModels: () => new Promise(() => {}) });
  const pending = tools.invokeTool(agent, { ...request, input: { prompt: "x", ...model } });
  expect(await tools.cancelToolRun(other, request.callId)).toBe(false);
  expect(await tools.cancelToolRun(agent, request.callId)).toBe(true);
  expect(await pending).toMatchObject({ errorCode: "TOOL_ABORTED", cancelled: true });
  expect(await tools.getToolRun(agent, request.callId)).toMatchObject({ status: "aborted" });
  expect(calls).toHaveLength(1);
});
