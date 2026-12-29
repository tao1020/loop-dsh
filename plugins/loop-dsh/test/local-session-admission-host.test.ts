import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { ConfigStore } from "../src/config.js";
import { LocalSessionAdmission } from "../src/local-session-admission.js";

test("installed DSH maintenance precedes tool capture and keeps tools across idle", {
  skip: !process.env.DSH_TOOLS_MODULE && "Set DSH_TOOLS_MODULE for the installed host lifecycle contract",
}, async () => {
  const packages = resolve(dirname(process.env.DSH_TOOLS_MODULE!), "../..");
  const load = (name: string) => import(pathToFileURL(join(packages, name, "lib/index.js")).href);
  const { Context } = await load("cordis");
  const llm = await load("dsh-llm");
  const ctx = new Context();
  const root = mkdtempSync(join(tmpdir(), "loop-host-lifetime-"));
  const configStore = new ConfigStore(root);
  configStore.update(config => ({ ...config, enabled: true, binding: {
    serverUrl: "https://loop.example", workspaceId: "workspace", agentId: "agent", agentName: "Agent", machineId: "machine", machineName: "Machine", isSuperAgent: true,
  } }));
  const contexts = new Map<string, any>();
  const registrations = new Map<string, () => void>();
  let attached = 0, released = 0;
  const requests: string[][] = [];
  let admission: LocalSessionAdmission | undefined;
  try {
    const nativeTools = existsSync(join(packages, "dsh-tool-registry-native", "lib/index.js"))
      ? "dsh-tool-registry-native" : "dsh-tool-executor-native";
    const sessions = existsSync(join(packages, "dsh-session-store", "lib/index.js"))
      ? ["dsh-session-store", "dsh-session-data-persisted"] : ["dsh-session"];
    for (const name of ["dsh-llm", ...sessions, "dsh-session-projection", "dsh-system-prompt", "dsh-tools", nativeTools, "dsh-agent", "dsh-agent-loop"]) {
      const module = await load(name);
      await ctx.plugin(module.default ?? module, name === "dsh-agent-loop" ? { agents: [] } : {});
    }
    // This deterministic adapter checks actual host scheduling and tool capture.
    // It is deliberately not reported as real-model business acceptance.
    class CaptureAdapter extends llm.LlmAdapter {
      async resolveModel(provider: string, model: string) { return { provider, id: model, name: model }; }
      async *stream(options: any) {
        requests.push((options.tools ?? []).map((tool: any) => tool.name));
        yield { type: "block-start", index: 0, blockType: "text" };
        yield { type: "text-delta", index: 0, text: "done" };
        yield { type: "block-end", index: 0, block: { type: "text", text: "done" } };
        yield { type: "finish", reason: { kind: "stop" } };
      }
    }
    ctx.llm.registerAdapter(["capture"], new CaptureAdapter());
    admission = new LocalSessionAdmission({ ctx, configStore,
      bridge: { isConnected: true, currentDaemonInstanceId: "daemon", hasRuntimeSession: id => contexts.has(id), getSessionContext: id => contexts.get(id) },
      resolveBindings: async () => [],
      resolveReceipt: async () => ({ schemaVersion: 1, desktopApiVersion: 2, instanceId: "daemon", pid: process.pid, baseUrl: "http://127.0.0.1:32123", controlToken: "control" }),
      fetchImpl: async (url, options) => {
        const id = JSON.parse(String(options?.body)).dshSessionId;
        await delay(30);
        if (String(url).endsWith("/release")) {
          released++; registrations.get(id)?.(); registrations.delete(id); contexts.delete(id);
          return Response.json({ attached: false });
        }
        attached++;
        const agent = ctx.agents.get(id);
        registrations.set(id, agent.ctx.get("tools").register({
          name: "loop_probe", description: "Native tool capture probe", parameters: {},
          output: { schema: { type: "integer" }, render: (value: unknown, result: unknown) => [{ type: "text", text: String(result) }] },
          execute: async () => attached,
        }));
        contexts.set(id, { hostSessionOnly: true, agentId: "agent", loopScopeKey: `agent:host:${id}`, loopEnv: {}, baseInstructions: "", developerInstructions: "" });
        return Response.json({ attached: true, dshSessionId: id });
      },
    });
    const agentOptions = { provider: "capture", model: "capture" };
    const agent = ctx.agentLoop.create
      ? await ctx.agentLoop.create("host-root", agentOptions, { cwd: root })
      : (await ctx.agents.create({ sessionId: "host-root", agentOptions, meta: { cwd: root } })).agent;
    assert.equal(attached, 0);
    const send = () => agent.followup(llm.createUserMessage({ content: [{ type: "text", text: "capture" }], source: { kind: "user" } }));
    send();
    assert.equal(agent.status, "idle", "input must be held in native maintenance before its first turn");
    await agent.whenIdle();
    assert.deepEqual(requests, [["loop_probe"]]);
    send(); // Both follow-ups reuse the admitted Process across the idle boundary.
    send();
    await agent.whenIdle();
    assert.deepEqual(requests, [["loop_probe"], ["loop_probe"], ["loop_probe"]]);
    assert.equal(attached, 1);
    assert.equal(released, 0);
    await admission.dispose();
    assert.equal(released, 1);
    assert.equal(contexts.size, 0);
    assert.ok(agent.session.snapshotEvents().filter((event: any) => event.type === "turn/end").every((event: any) => event.data.reason.kind === "completed"));
  } finally {
    await admission?.dispose();
    await ctx.fiber.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});
