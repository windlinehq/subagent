import { TOOLS_EDITABLE_FIELDS } from "@windline/sdk";
import type { PluginContext, PluginDefinition, ToolRunRecord, ToolsScopeProvider } from "@windline/sdk";
import { execute, failure, spec, validate } from "./tools";

let ctx: PluginContext;
const runs = new Map<string, ToolRunRecord>();
const active = new Map<string, AbortController>();
const finished: string[] = [];

function allowed(caller: string, run: ToolRunRecord, permission: string) {
  return caller === run.caller || ctx.permissions.check({ principal: caller, permission }).allowed;
}

function describe() {
  const tool = structuredClone(spec);
  const providers = ctx.scopes.providers("inference@1");
  if (providers.length) tool.description += ` Installed providers: ${providers.join(", ")}.`;
  return tool;
}

const tools: ToolsScopeProvider = {
  listTools(_, filter) {
    if (filter?.tags?.length) return [];
    if (filter?.prefix && !spec.name.startsWith(filter.prefix)) return [];
    if (filter?.names && !filter.names.includes(spec.name)) return [];
    return [describe()];
  },
  getTool(_, name) {
    return name === spec.name ? describe() : null;
  },

  async invokeTool({ caller }, request) {
    // Only Agent can attest to the session, project and active run.
    const agent = ctx.scopes.providers("agent@1")[0];
    if (!agent || caller !== `plugin:${agent}` || request?.delegation !== undefined) {
      return failure("TOOL_PERMISSION_DENIED", "Only Agent can call subagent tools.");
    }
    if (!request || typeof request.callId !== "string" || !request.callId.trim()) {
      return failure("TOOL_INVALID_INPUT", "Missing call ID.");
    }
    const { callId, name, input, sessionId, runId, ownerUserId, timeoutMs } = request;
    if (name !== spec.name) return failure("TOOL_NOT_FOUND", "Unknown tool.");
    if (runs.has(callId)) return failure("TOOL_INVALID_INPUT", "Call ID already used.");
    if (!validate(input)) {
      const error = validate.errors?.[0];
      return failure("TOOL_INVALID_INPUT", `Invalid ${name} input${error?.instancePath}: ${error?.message}.`);
    }
    if (timeoutMs !== undefined && (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2147483647)) {
      return failure("TOOL_INVALID_INPUT", "Invalid timeout.");
    }

    const controller = new AbortController();
    let timeoutController: AbortController | undefined;
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    const signals = [controller.signal];
    if (request.signal) signals.push(request.signal);
    if (timeoutMs) {
      timeoutController = new AbortController();
      timeoutId = setTimeout(() => {
        timeoutController!.abort(new DOMException("The operation timed out.", "TimeoutError"));
      }, timeoutMs);
      signals.push(timeoutController.signal);
    }
    const signal = signals.length === 1 ? controller.signal : AbortSignal.any(signals);
    const now = new Date().toISOString();
    const run: ToolRunRecord = {
      callId, caller, provider: ctx.name, toolName: name, sessionId, runId, ownerUserId,
      idempotencyKey: request.idempotencyKey, input: structuredClone(input),
      status: "running", startedAt: now, updatedAt: now,
    };
    runs.set(callId, run);
    active.set(callId, controller);
    let result: Awaited<ReturnType<typeof execute>>;
    try {
      result = await execute(ctx, request, input, signal);
    } finally {
      if (timeoutId !== undefined) clearTimeout(timeoutId);
    }
    if (active.get(callId) !== controller) return result; // Unloaded during the call.
    active.delete(callId);
    run.result = structuredClone(result);
    run.errorCode = result.errorCode;
    run.status = result.cancelled ? "aborted" : result.isError ? "failed" : "completed";
    run.updatedAt = run.finishedAt = new Date().toISOString();
    finished.push(callId);
    if (finished.length > 64) runs.delete(finished.shift()!);
    return result;
  },

  cancelToolRun({ caller }, id) {
    const controller = active.get(id);
    if (!controller || !allowed(caller, runs.get(id)!, "tools.runs.manage")) return false;
    controller.abort();
    return true;
  },
  getToolRun({ caller }, id) {
    const run = runs.get(id);
    return run && allowed(caller, run, "tools.runs.read") ? structuredClone(run) : null;
  },
  listToolRuns({ caller }, filter) {
    const limit = Math.max(0, filter?.limit ?? 100);
    if (limit === 0 || runs.size === 0) return [];
    const values = [...runs.values()];
    const result: ToolRunRecord[] = [];
    let hasReadPerm: boolean | undefined;
    for (let i = values.length - 1; i >= 0 && result.length < limit; i--) {
      const run = values[i]!;
      if (filter?.sessionId && run.sessionId !== filter.sessionId) continue;
      if (filter?.runId && run.runId !== filter.runId) continue;
      if (filter?.toolName && run.toolName !== filter.toolName) continue;
      if (filter?.status && run.status !== filter.status) continue;
      if (caller !== run.caller) {
        if (hasReadPerm === undefined) {
          hasReadPerm = ctx.permissions.check({ principal: caller, permission: "tools.runs.read" }).allowed;
        }
        if (!hasReadPerm) continue;
      }
      result.push(structuredClone(run));
    }
    return result;
  },
};

export default {
  scopes: { "tools@1": tools },
  editableFields: TOOLS_EDITABLE_FIELDS,
  init(context) { ctx = context; },
  unload() {
    for (const controller of active.values()) controller.abort();
    active.clear();
    runs.clear();
    finished.length = 0;
  },
} satisfies PluginDefinition;
