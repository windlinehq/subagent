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

const messageSpec: ToolSpec = {
  name: "message_subagent",
  provider: "windline-subagent",
  description: "Send a follow-up to an existing child session. Its answer or failure will interrupt this session automatically.",
  idempotency: "non_idempotent",
  inputSchema: {
    type: "object",
    properties: {
      sessionId: { ...nonBlank, description: "Child sessionId returned by subagent or list_subagents." },
      message: { ...nonBlank, description: "Follow-up message for the child." },
      delivery: {
        type: "string", enum: ["queue", "interrupt"],
        description: "Queue after current work (default) or interrupt the child's current turn.",
      },
    },
    required: ["sessionId", "message"],
    additionalProperties: false,
  },
};

const limit = { type: "integer", minimum: 1, maximum: 100 };
const listSpec: ToolSpec = {
  name: "list_subagents",
  provider: "windline-subagent",
  description: "List this session's subagents, newest first, with live status, session IDs, model and latest run. Pass nextCursor back as cursor for more.",
  idempotency: "read_only",
  inputSchema: {
    type: "object",
    properties: { cursor: nonBlank, limit: { ...limit, description: "Number of sessions (default 25)." } },
    additionalProperties: false,
  },
};

const readSpec: ToolSpec = {
  name: "read_subagent",
  provider: "windline-subagent",
  description: "Read a child session's status and saved conversation, including tool calls and results. Defaults to the latest messages in chronological order. Use nextBeforeSeq as beforeSeq for older messages, or afterSeq for new messages.",
  idempotency: "read_only",
  inputSchema: {
    type: "object",
    properties: {
      sessionId: { ...nonBlank, description: "Child sessionId returned by subagent or list_subagents." },
      limit: { ...limit, description: "Number of messages (default 20)." },
      beforeSeq: { type: "integer", minimum: 1, description: "Read messages before this sequence number." },
      afterSeq: { type: "integer", minimum: 0, description: "Read messages after this sequence number. Use 0 to start at the beginning." },
    },
    required: ["sessionId"],
    not: { required: ["beforeSeq", "afterSeq"] },
    additionalProperties: false,
  },
};

type SpawnInput = { prompt: string; title?: string } & Partial<ModelRef>;
type MessageInput = { sessionId: string; message: string; delivery?: DeliveryMode };
type ListInput = { limit?: number; cursor?: string };
type ReadInput = { sessionId: string; limit?: number; beforeSeq?: number; afterSeq?: number };
const ajv = new Ajv();
export const catalog = [
  { spec: spawnSpec, validate: ajv.compile<SpawnInput>(spawnSpec.inputSchema) },
  { spec: messageSpec, validate: ajv.compile<MessageInput>(messageSpec.inputSchema) },
  { spec: listSpec, validate: ajv.compile<ListInput>(listSpec.inputSchema) },
  { spec: readSpec, validate: ajv.compile<ReadInput>(readSpec.inputSchema) },
];

export function failure(errorCode: ToolErrorCode, text: string, cancelled = false): ToolResult {
  return { content: [{ type: "text", text }], isError: true, errorCode, ...(cancelled && { cancelled }) };
}

export async function execute(
  ctx: PluginContext, request: ToolInvocationRequest, input: SpawnInput | MessageInput | ListInput | ReadInput, signal: AbortSignal,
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
    if ("message" in input) return await send(input.sessionId, input.message, input.delivery ?? "queue");
    if (!("prompt" in input)) {
      const method = "sessionId" in input ? "readSubagent" : "listSubagents";
      const page = await agent.call(method, { ...input, parentSessionId, parentRunId });
      signal.throwIfAborted();
      return { content: [{ type: "text", text: JSON.stringify(page) }] };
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
