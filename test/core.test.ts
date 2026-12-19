import { expect, test } from "bun:test";
import { mkdir, mkdtempDisposable, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { startCore } from "@windline/core";
import type {
  AgentScope, InferenceRunRequest, InferenceScopeProvider, PluginContext, PluginDefinition, ToolResult,
} from "@windline/sdk";

test.each(["busy", "idle", "stop"])("subagent completion with parent state %s", async mode => {
  await using tmp = await mkdtempDisposable(join(tmpdir(), "windline-subagent-"));
  const home = tmp.path;
  const plugins = join(home, "plugins");
  const fixture = join(plugins, "fixture");
  await mkdir(fixture, { recursive: true });
  await symlink(resolve(import.meta.dir, ".."), join(plugins, "windline-subagent"));
  await symlink(resolve(import.meta.dir, "../../agent"), join(plugins, "windline-agent"));
  await writeFile(join(fixture, "windline.json"), JSON.stringify({
    name: "fixture", entry: "index.js", provides: ["inference@1"], want: ["agent@1"],
  }));

  const selection = { provider: "fixture", model: "worker", effort: "high", fast: true };
  const input = { ...selection, prompt: "Check the parser.", title: "Parser review" };
  const spawned = Promise.withResolvers<ToolResult>();
  const started = Promise.withResolvers<InferenceRunRequest>();
  const finishChild = Promise.withResolvers<void>();
  const parentEnded = Promise.withResolvers<string>();
  const resumed = Promise.withResolvers<InferenceRunRequest>();
  let parentTurns = 0;
  const inference: InferenceScopeProvider = {
    getCapabilities: () => ({
      provider: "fixture", label: "Fixture", supportsTools: true, supportsStreaming: true,
      supportsStructuredOutput: false, supportsImages: false, canDisableNativeTools: true,
      nativeToolsDisabled: true, unmediatedNativeTools: [], triggersOwnCompaction: false,
      exposesCompactionBoundary: false,
    }),
    listModels: () => ["parent", "worker"].map(id => ({
      provider: "fixture", id, label: id, supportsTools: true, supportsFast: true, efforts: ["high"],
    })),
    async run(_, request, options) {
      if (request.model === "parent") {
        if (++parentTurns > 1) {
          resumed.resolve(request);
          return { reason: "stop", text: "Received." };
        }
        const tools = options?.tools;
        if (!tools?.list().some(t => t.name === "subagent")) throw new Error("Missing subagent tool");
        spawned.resolve(await tools.call("call-1", "subagent", input, options!.signal!));
        if (mode !== "idle") {
          await new Promise<void>(resolve => {
            if (options!.signal!.aborted) resolve();
            else options!.signal!.addEventListener("abort", () => resolve(), { once: true });
          });
          return { reason: "cancelled", text: "" };
        }
      } else {
        started.resolve(request);
        options?.signal?.addEventListener("abort", () => finishChild.resolve(), { once: true });
        await finishChild.promise;
        if (mode === "idle") throw new Error("Worker unavailable");
        return { reason: "stop", reasoning: "Private reasoning", text: "Parser review complete." };
      }
      return { reason: "stop", text: "done" };
    },
  };
  let ctx!: PluginContext;
  const entry = join(fixture, "index.js");
  await writeFile(entry, "export default {};");
  Object.assign((await import(entry)).default, {
    init(context) { ctx = context; },
    scopes: { "inference@1": inference },
  } satisfies PluginDefinition);

  const core = await startCore({ home, log() {} });
  try {
    expect(core.rejected).toEqual([]);
    const p = core.permissions;
    p.attachPrincipal("plugin:windline-agent", "root");
    const service = p.createUser("subagent-service");
    p.attachPrincipal("plugin:windline-subagent", service.id);
    for (const node of ["agent.subagents.spawn", "inference.models.read", "inference.run"]) {
      p.grantUserPermission(service.id, node);
    }
    const { token } = core.tokens.mint({ userId: "root" });
    const { delegation } = ctx.tokens.signDelegation({ token, plugin: "windline-agent" });
    const agent = ctx.scope("agent@1");
    const call = <K extends keyof AgentScope>(method: K, ...args: Parameters<NonNullable<AgentScope[K]>>) =>
      agent.call(method, ...args) as ReturnType<NonNullable<AgentScope[K]>>;
    const project = await call("createProject", { name: "Test", workspaceDir: home, delegation });
    const parent = await call("createSession", {
      projectId: project.id, model: { provider: "fixture", model: "parent" }, approvalMode: "bypass", delegation,
    });
    const turn = await call("sendMessage", {
      sessionId: parent.id, parts: [{ type: "text", text: "Parent only" }], delegation,
    }, { onDelta(delta) {
      if (delta.type === "finish") {
        parentEnded.resolve(delta.outcome);
        if (delta.outcome !== "completed") spawned.reject(new Error(JSON.stringify(delta)));
      }
    } });
    const result = await spawned.promise;
    expect(result.isError).toBeUndefined();
    const part = result.content[0];
    if (part?.type !== "text") throw new Error("Expected a text result");
    const { sessionId, runId } = JSON.parse(part.text);
    const { sessions } = await call("listSessions", { parentSessionId: parent.id, delegation });
    expect(sessions).toMatchObject([{
      id: sessionId, parentSessionId: parent.id, parentRunId: turn.runId, projectId: project.id,
      ownerUserId: parent.ownerUserId, title: input.title, model: selection, approvalMode: "manual",
    }]);
    const request = await started.promise;
    expect(request).toMatchObject({ runId, model: "worker", fast: true, effort: "high", handoff: { sessionId } });
    expect(JSON.stringify(request.handoff)).toContain(input.prompt);
    expect(JSON.stringify(request.handoff)).not.toContain("Parent only");
    if (mode === "stop") {
      await call("interruptSession", parent.id, { delegation });
      expect(parentTurns).toBe(1);
      expect((await call("getSessionState", parent.id, { delegation })).queuedInputs).toEqual([]);
      return;
    }
    if (mode === "idle") expect(await parentEnded.promise).toBe("completed");
    finishChild.resolve();
    if (mode === "busy") expect(await parentEnded.promise).toBe("cancelled");
    const next = await resumed.promise;
    expect(next.handoff?.sessionId).toBe(parent.id);
    expect(next.runId).not.toBe(turn.runId);
    const notice = next.handoff?.entries.at(-1);
    expect(notice).toMatchObject({ role: "user", untrusted: true });
    const text = JSON.stringify(notice?.parts);
    expect(text).toContain(sessionId);
    expect(text).toContain(runId);
    expect(text).toContain(mode === "idle" ? "Worker unavailable" : "Parser review complete.");
    expect(text).not.toContain("Private reasoning");
    expect(parentTurns).toBe(2);
  } finally {
    finishChild.resolve();
    await core.stop();
  }
});
