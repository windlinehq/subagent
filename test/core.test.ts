import { expect, test } from "bun:test";
import { mkdir, mkdtempDisposable, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { startCore } from "@windline/core";
import type {
  AgentScope, InferenceRunRequest, InferenceScopeProvider, PluginContext, PluginDefinition, ToolResult,
} from "@windline/sdk";

test("a tool call in a real Agent turn starts a fresh child under that turn", async () => {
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
        const tools = options?.tools;
        if (!tools?.list().some(t => t.name === "subagent")) throw new Error("Missing subagent tool");
        spawned.resolve(await tools.call("call-1", "subagent", input, options!.signal!));
      } else {
        started.resolve(request);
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
      if (delta.type === "finish" && delta.outcome !== "completed") spawned.reject(new Error(JSON.stringify(delta)));
    } });
    const result = await spawned.promise;
    expect(result).toEqual({ content: [{ type: "text", text: expect.any(String) }] });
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
  } finally {
    await core.stop();
  }
});
