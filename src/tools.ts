import { REASONING_EFFORTS } from "@windline/sdk";
import type {
  AgentScope, DeliveryMode, ModelRef, PluginContext, ToolErrorCode, ToolInvocationRequest, ToolResult, ToolSpec,
} from "@windline/sdk";
import Ajv from "ajv/dist/2020.js";

const nonBlank = { type: "string", pattern: "\\S" };
const spawnSpec: ToolSpec = {
  name: "subagent",
  provider: "windline-subagent",
  description: "Start a fresh child session in this project. Give it a self-contained prompt. Returns session and run IDs immediately. Its final answer or failure will interrupt this session automatically. Omit model settings to use the project or Agent default.",
  idempotency: "non_idempotent",
  inputSchema: {
    type: "object",
    properties: {
      prompt: { ...nonBlank, description: "First message to the child." },
      title: nonBlank,
      provider: { ...nonBlank, description: "Windline inference plugin name. Supply together with model." },
      model: { ...nonBlank, description: "Model ID from that provider." },
      effort: { type: "string", enum: REASONING_EFFORTS, description: "Reasoning effort supported by the selected model." },
      fast: { type: "boolean", description: "Enable fast mode only on a model that supports it." },
    },
    required: ["prompt"],
    dependentRequired: { provider: ["model"], model: ["provider"], effort: ["model"], fast: ["model"] },
    additionalProperties: false,
  },
};

const manageSpec: ToolSpec = {
  name: "manage_subagent",
  provider: "windline-subagent",
  description: "List this session's children with live status, read a child's saved transcript including tool calls and results, message it, or stop its work and clear its queue. Replies and failures interrupt this session automatically. Stopping preserves history and sends no completion notice.",
  idempotency: "non_idempotent",
  inputSchema: {
    type: "object",
    properties: {
      action: { type: "string", enum: ["list", "read", "message", "stop"] },
      sessionId: { ...nonBlank, description: "Child ID from subagent or list. Required except for list." },
      message: { ...nonBlank, description: "Required for message." },
      delivery: {
        type: "string", enum: ["queue", "interrupt"],
        description: "Queue the message after current work (default) or interrupt the child's current turn.",
      },
      limit: { type: "integer", minimum: 1, maximum: 100, description: "List defaults to 25 children, read to the latest 20 messages." },
      cursor: { ...nonBlank, description: "List more children using nextCursor." },
      beforeSeq: { type: "integer", minimum: 1, description: "Read older messages using nextBeforeSeq." },
      afterSeq: { type: "integer", minimum: 0, description: "Read newer messages using nextAfterSeq or 0 to start at the beginning." },
    },
    required: ["action"],
    additionalProperties: false,
    if: { properties: { action: { const: "list" } } },
    then: { propertyNames: { enum: ["action", "cursor", "limit"] } },
    else: {
      required: ["sessionId"],
      if: { properties: { action: { const: "read" } } },
      then: {
        propertyNames: { enum: ["action", "sessionId", "limit", "beforeSeq", "afterSeq"] },
        not: { required: ["beforeSeq", "afterSeq"] },
      },
      else: {
        if: { properties: { action: { const: "message" } } },
        then: { required: ["message"], propertyNames: { enum: ["action", "sessionId", "message", "delivery"] } },
        else: { propertyNames: { enum: ["action", "sessionId"] } },
      },
    },
  },
};

type SpawnInput = { prompt: string; title?: string } & Partial<ModelRef>;
type ManageInput =
  | { action: "list"; limit?: number; cursor?: string }
  | { action: "read"; sessionId: string; limit?: number; beforeSeq?: number; afterSeq?: number }
  | { action: "message"; sessionId: string; message: string; delivery?: DeliveryMode }
  | { action: "stop"; sessionId: string };
const ajv = new Ajv();
export const catalog = [
  { spec: spawnSpec, validate: ajv.compile<SpawnInput>(spawnSpec.inputSchema) },
  { spec: manageSpec, validate: ajv.compile<ManageInput>(manageSpec.inputSchema) },
];

export function failure(errorCode: ToolErrorCode, text: string, cancelled = false): ToolResult {
  return { content: [{ type: "text", text }], isError: true, errorCode, ...(cancelled && { cancelled }) };
}

export async function execute(
  ctx: PluginContext, request: ToolInvocationRequest, input: SpawnInput | ManageInput, signal: AbortSignal,
): Promise<ToolResult & { backgroundJobId?: string }> {
  const { sessionId: parentSessionId, projectId, runId: parentRunId, untrusted } = request;
  if (!parentSessionId || !projectId || !parentRunId) {
    return failure("TOOL_INVALID_INPUT", "An active parent session, project and run are required.");
  }

  let childId: string | undefined;
  try {
    signal.throwIfAborted();
    const agent = ctx.scope("agent@1");
    const call = <K extends "listModels" | "createSession" | "sendMessage">(method: K, arg: Parameters<AgentScope[K]>[0]) =>
      agent.call(method, arg) as ReturnType<AgentScope[K]>;
    async function send(sessionId: string, text: string, delivery?: DeliveryMode) {
      signal.throwIfAborted();
      const { runId, queued } = await call("sendMessage", {
        sessionId, parentRunId, parts: [{ type: "text", text }], untrusted, ...(delivery && { delivery }),
      });
      return {
        backgroundJobId: runId,
        content: [{ type: "text" as const, text: JSON.stringify({ sessionId, runId, queued }) }],
      };
    }
    if ("action" in input) {
      if (input.action === "message") return await send(input.sessionId, input.message, input.delivery ?? "queue");
      const { action, ...params } = input;
      const method = { list: "listSubagents", read: "readSubagent", stop: "stopSubagent" }[action];
      const result = await agent.call(method, { ...params, parentSessionId, parentRunId });
      signal.throwIfAborted();
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    }

    const { prompt, title, provider, model, effort, fast } = input;
    let selection: ModelRef | undefined;
    if (provider && model) {
      // Model discovery may involve a remote provider. Stop waiting on cancellation.
      const stopped = Promise.withResolvers<never>();
      const abort = () => stopped.reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
      const models = await Promise.race([call("listModels", { provider }), stopped.promise])
        .finally(() => signal.removeEventListener("abort", abort));
      signal.throwIfAborted();
      const info = models.find(m => m.provider === provider && m.id === model);
      if (!info) {
        const choices = models.slice(0, 30).map(m => m.id).join(", ") || "none";
        return failure("TOOL_INVALID_INPUT", `Unknown model ${provider}/${model}. Available models: ${choices}.`);
      }
      if (effort && !info.efforts?.includes(effort)) {
        return failure("TOOL_INVALID_INPUT", `Unsupported reasoning effort. Supported efforts: ${info.efforts?.join(", ") || "none"}.`);
      }
      if (fast && !info.supportsFast) {
        return failure("TOOL_INVALID_INPUT", `${provider}/${model} does not support fast mode.`);
      }
      selection = { provider, model, ...(effort && { effort }), ...(fast !== undefined && { fast }) };
    }

    const child = await call("createSession", {
      projectId, parentSessionId, parentRunId, ...(title && { title }), ...(selection && { model: selection }),
    });
    childId = child.id;
    return await send(childId, prompt);
  } catch (error) {
    const prefix = childId ? `Created session ${childId}, but could not start its turn. ` : "";
    if (signal.aborted) {
      const timeout = signal.reason?.name === "TimeoutError";
      return failure(timeout ? "TOOL_TIMEOUT" : "TOOL_ABORTED", prefix + (timeout ? "Timed out." : "Cancelled."), true);
    }
    return failure("TOOL_EXECUTION_ERROR", prefix + (error instanceof Error ? error.message : "Subagent request failed."));
  }
}
