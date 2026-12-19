import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { configureHostSessionServices } from "../src/host-runtime-services.js";
import type { DshAgentHandle, SessionOpenRequest } from "../src/runtime-bridge.js";

const loadMcpPlugin = async () => ({ name: "explicit-test-mcp-peer" });

function fixture() {
  const prompts = new Map<string, unknown>();
  const providers = new Map<string, Record<string, unknown>>();
  const tools = new Map<string, any>();
  const listeners = new Map<string, (...args: any[]) => any>();
  const agents = new Map<string, DshAgentHandle>();
  const plugins: Array<{ config: any; disposed: boolean }> = [];
  let selection: Record<string, unknown> = { provider: "host-provider", model: "host-model" };
  const services: Record<string, unknown> = {
    systemPrompt: { section(spec: { name: string }) { prompts.set(spec.name, spec); return () => { prompts.delete(spec.name); }; } },
    piAiProviders: { register(name: string, spec: Record<string, unknown>) { providers.set(name, spec); return () => { providers.delete(name); }; } },
    tools: { register(spec: any) { tools.set(spec.name, spec); return () => { tools.delete(spec.name); }; } },
    agents: { get(id: string) { return agents.get(id); } },
  };
  const ctx = {
    get(name: string) { return services[name]; },
    // Optional Cordis services must be obtained through get(), not an undeclared injected property.
    get agents(): never { throw new Error("agents was not injected into this plugin context"); },
    on(name: string, listener: (...args: any[]) => any) { listeners.set(name, listener); return () => { listeners.delete(name); }; },
    async plugin(_plugin: unknown, config: unknown) {
      const record = { config, disposed: false };
      plugins.push(record);
      return { async dispose() { record.disposed = true; } };
    },
  };
  const agent = {
    session: { id: "session-a", header: {} }, ctx,
    model: { current() { return { ...selection }; }, select(value: Record<string, unknown>) { selection = { ...value }; } },
  } as unknown as DshAgentHandle;
  agents.set(agent.session.id, agent);
  const request: SessionOpenRequest = {
    sessionId: agent.session.id, mode: "create", agentId: "loop-agent", loopScopeKey: "scope-a",
    baseInstructions: "Loop base instructions", developerInstructions: "Workspace instructions",
    provider: "deepseek", model: "deepseek-v4-pro", reasoningEffort: "high",
    loopEnv: {
      LOOP_DSH_MCP_URL: "http://127.0.0.1:12345/mcp", LOOP_DSH_MCP_TOKEN: "session-mcp-secret",
      LOOP_DSH_MODEL_BASE_URL: "http://127.0.0.1:12346/v1", LOOP_DSH_MODEL_API_KEY: "session-model-secret",
      LOOP_DSH_MODEL_WIRE_API: "openai", LOOP_DSH_MODEL_ID: "loop/deepseek-v4-pro",
      LOOP_EXEC_BASE_URL: "http://127.0.0.1:12347/api/internal/exec/servers/srv_1/agents/agt_1",
      LOOP_EXEC_TOKEN_FILE: "/private/session-a-token",
    },
  };
  return { agent, request, prompts, providers, tools, listeners, agents, services, plugins };
}

test("session services bind model credentials only to the owning session and descendants", async () => {
  const f = fixture();
  const originalEnv = process.env.LOOP_DSH_MODEL_API_KEY;
  const release = await configureHostSessionServices(f.agent, f.request, { loadMcpPlugin });
  try {
    const selected = f.agent.model!.current!() as Record<string, unknown>;
    const provider = String(selected.provider);
    assert.match(provider, /^loop-/);
    assert.equal((f.providers.get(provider) as { streamIdleTimeoutMs?: number }).streamIdleTimeoutMs, 300_000);
    assert.equal((f.providers.get(provider) as { timeoutMs?: number }).timeoutMs, 600_000);
    assert.deepEqual((f.providers.get(provider) as { retryPolicy?: unknown }).retryPolicy, {
      mode: "normal", maxRetries: 1,
      retryableCodes: ["EMPTY_RESPONSE", "INVALID_TOOL_ARGUMENTS", "RATE_LIMIT", "SERVER", "TRANSPORT"],
    });
    assert.equal(selected.model, "loop/deepseek-v4-pro");
    assert.equal(selected.reasoningEffort, "high");
    assert.equal(JSON.stringify([...f.providers.values()]).includes("session-model-secret"), false);
    assert.equal(process.env.LOOP_DSH_MODEL_API_KEY, originalEnv);
    assert.equal(f.plugins[0].config.headers.Authorization, "Bearer session-mcp-secret");
    assert.equal(f.plugins[0].config.headers["X-Loop-Host-Session-ID"], "session-a");
    assert.equal(f.plugins[0].config.failOnStartupError, true);
    assert.equal(f.plugins[0].config.toolLoading, "on-demand");
    const headersHook = f.listeners.get("llm-pi-ai/request-headers")!;
    const invoke = (sessionId: string, baseURL = f.request.loopEnv.LOOP_DSH_MODEL_BASE_URL, route = provider) => {
      const headers = new Headers();
      return headersHook({ provider: route, sessionId, baseURL }, headers, () => headers) as Headers;
    };
    assert.equal(invoke("session-a").get("Authorization"), "Bearer session-model-secret");
    f.agents.set("child", { session: { id: "child", header: { parentSession: "session-a" } } } as DshAgentHandle);
    assert.equal(invoke("child").get("Authorization"), "Bearer session-model-secret");
    assert.throws(() => invoke("unrelated-session"), /different session/);
    assert.throws(() => invoke("session-a", "https://other.example"), /endpoint changed/);
    assert.equal(invoke("unrelated-session", "https://other.example", "host-provider").get("Authorization"), null);
    f.agents.set("cycle-a", { session: { id: "cycle-a", header: { parentSession: "cycle-b" } } } as DshAgentHandle);
    f.agents.set("cycle-b", { session: { id: "cycle-b", header: { parentSession: "cycle-a" } } } as DshAgentHandle);
    assert.throws(() => invoke("cycle-a"), /different session/);
    await Promise.all([release(), release()]);
    assert.deepEqual(f.agent.model!.current!(), { provider: "host-provider", model: "host-model" });
    assert.equal(f.prompts.size + f.providers.size + f.tools.size + f.listeners.size, 0);
    assert.equal(f.plugins[0].disposed, true);
    assert.throws(() => invoke("session-a"), /detached/);
  } finally { await release(); }
});

test("session services support DSH 0.2.2-rc.5 without piAiProviders or MCP on-demand config fields", async () => {
  const f = fixture();
  delete f.services.piAiProviders;
  let activeSnapshot: Record<string, any> = {};
  f.services.llm = {
    registerAdapter() { return { replace() {} }; },
  };
  const legacyMcpPlugin = {
    name: "mcp-client-022",
    Config: { type: "union", list: [{ dict: { transport: "streamable-http", serverName: "string", url: "string", failOnStartupError: "boolean" } }] },
  };
  const fakePiAi = {
    apply(innerCtx: any, config: { providers: { get(): Record<string, any> } }) {
      activeSnapshot = { ...config.providers.get() };
      innerCtx.on("loader/volatile-update", () => { activeSnapshot = { ...config.providers.get() }; });
    },
  };
  const release = await configureHostSessionServices(f.agent, f.request, {
    loadMcpPlugin: async () => legacyMcpPlugin,
    loadPiAiPlugin: async () => fakePiAi,
  });
  try {
    assert.equal(f.plugins[0].config.toolLoading, undefined, "0.2.2-rc.5 MCP config must omit toolLoading");
    assert.equal(f.plugins[0].config.catalogDescriptionMaxLength, undefined);
    const selected = f.agent.model!.current!() as Record<string, unknown>;
    assert.match(String(selected.provider), /^loop-/);
    assert.equal(Object.keys(activeSnapshot).length, 1);
    await release();
    assert.equal(Object.keys(activeSnapshot).length, 0);
  } finally { await release(); }
});

test("default context exposes discovery while detailed guidance is requested per capability", async () => {
  const f = fixture();
  const release = await configureHostSessionServices(f.agent, f.request, { loadMcpPlugin });
  try {
    const prompt = f.prompts.get("loop-tool-interface") as { text: string };
    assert.ok(prompt.text.length < 700);
    assert.equal(prompt.text.includes("follow_replies"), false);
    assert.equal(prompt.text.includes("notification_get"), false);
    const guide = f.tools.get("loop_guide");
    const delivery = await guide.execute({ topic: "delivery" });
    assert.match(delivery.text, /follow_replies/);
    assert.match(delivery.text, /current turn finishes/);
    const discovery = await guide.execute({ topic: "discovery" });
    assert.match(discovery.text, /--input-schema/);
    assert.doesNotMatch(discovery.text, /notification_get/);
    const resources = await guide.execute({ topic: "resources" });
    assert.match(resources.text, /\/mentions\/doc\/<docId>/);
    assert.match(resources.text, /do not notify participants/);
    assert.equal(f.tools.has("loop_exec"), true);
    await assert.rejects(guide.execute({ topic: "all" }), /Choose one/);
    await release();
    await assert.rejects(guide.execute({ topic: "delivery" }), /detached/);
  } finally { await release(); }
});

test("anthropic binding uses x-api-key and cleanup preserves a later user model choice", async () => {
  const f = fixture();
  f.request.loopEnv.LOOP_DSH_MODEL_WIRE_API = "anthropic";
  const release = await configureHostSessionServices(f.agent, f.request, { loadMcpPlugin });
  try {
    const selected = f.agent.model!.current!() as Record<string, unknown>;
    const headers = new Headers();
    f.listeners.get("llm-pi-ai/request-headers")!({ provider: selected.provider, sessionId: "session-a", baseURL: f.request.loopEnv.LOOP_DSH_MODEL_BASE_URL }, headers, () => headers);
    assert.equal(headers.get("x-api-key"), "session-model-secret");
    assert.equal(headers.get("Authorization"), null);
    f.agent.model!.select({ provider: "another-host-provider", model: "user-choice" });
  } finally { await release(); }
  assert.deepEqual(f.agent.model!.current!(), { provider: "another-host-provider", model: "user-choice" });
});

test("partial session setup rolls back prompts and MCP without accepting missing tools", async () => {
  for (const failure of ["missing-mcp", "remote-mcp", "missing-mcp-token", "unsupported-model"] as const) {
    const f = fixture();
    if (failure === "missing-mcp") delete f.request.loopEnv.LOOP_DSH_MCP_URL;
    if (failure === "remote-mcp") f.request.loopEnv.LOOP_DSH_MCP_URL = "https://not-local.example/mcp";
    if (failure === "missing-mcp-token") delete f.request.loopEnv.LOOP_DSH_MCP_TOKEN;
    if (failure === "unsupported-model") f.request.loopEnv.LOOP_DSH_MODEL_WIRE_API = "unsupported";
    await assert.rejects(configureHostSessionServices(f.agent, f.request, { loadMcpPlugin }));
    assert.equal(f.prompts.size + f.providers.size + f.tools.size + f.listeners.size, 0, failure);
    assert.equal(f.plugins.every(plugin => plugin.disposed), true, failure);
  }
});

test("loop_exec calls daemon HTTP directly for help, schemas, structured actions, and replay headers", async () => {
  const f = fixture();
  const root = mkdtempSync(join(tmpdir(), "loop-dsh-exec-http-"));
  const tokenFile = join(root, "exec.token");
  writeFileSync(tokenFile, "session-exec-token-v1\n");
  f.request.loopEnv.LOOP_EXEC_TOKEN_FILE = tokenFile;

  const calls: Array<{ method: string; url: string; headers: Record<string, string>; body?: string }> = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    const body = typeof init?.body === "string" ? init.body : undefined;
    calls.push({ method: init?.method ?? "GET", url, headers, body });

    if (url.includes("/help")) {
      const parsed = new URL(url);
      if (parsed.searchParams.get("mode") === "input-schema") {
        return new Response(JSON.stringify({ type: "object", properties: { title: { type: "string" } } }), { status: 200 });
      }
      return new Response(`help:${parsed.searchParams.get("domain") ?? "root"}:${parsed.searchParams.get("action") ?? ""}`, { status: 200 });
    }
    if (url.endsWith("/fail/now")) {
      return new Response(JSON.stringify({ error: { code: "upstream_failure", problem: "expected failure" } }), { status: 502 });
    }
    return new Response(JSON.stringify({ ok: true, url, body: body ? JSON.parse(body) : null }), { status: 200 });
  };

  const release = await configureHostSessionServices(f.agent, f.request, { loadMcpPlugin, fetchImpl });
  try {
    const tool = f.tools.get("loop_exec");
    // Later mutation of the caller's request must not change this session's capability.
    f.request.loopEnv.LOOP_EXEC_TOKEN_FILE = "/wrong/session-token";

    const rootHelp = await tool.execute({ argv: ["--help"] }, { signal: new AbortController().signal });
    assert.equal(rootHelp.exitCode, 0);
    assert.equal(rootHelp.stdout, "help:root:");
    assert.equal(calls[0].headers.authorization, "Bearer session-exec-token-v1");

    const schemaRes = await tool.execute({ argv: ["task", "create", "--input-schema"] }, { signal: new AbortController().signal });
    assert.equal(schemaRes.exitCode, 0);
    assert.equal(JSON.parse(schemaRes.stdout).type, "object");

    // Token rotation on disk is picked up without restarting the session.
    writeFileSync(tokenFile, "session-exec-token-v2");
    const input = { kind: "humans", requestId: "req-123", query: '中文 "quoted" $(not-a-command)' };
    const structured = await tool.execute({ argv: ["workspace", "list"], input }, { signal: new AbortController().signal });
    assert.equal(structured.exitCode, 0);
    const lastCall = calls[calls.length - 1];
    assert.equal(lastCall.method, "POST");
    assert.equal(lastCall.url, `${f.request.loopEnv.LOOP_EXEC_BASE_URL}/workspace/list`);
    assert.equal(lastCall.headers.authorization, "Bearer session-exec-token-v2");
    assert.equal(lastCall.headers["idempotency-key"], "req-123");
    assert.equal(lastCall.headers["x-request-id"], "req-123");
    assert.deepEqual(JSON.parse(lastCall.body!), input);

    await assert.rejects(tool.execute({ argv: ["workspace", "list", "{}"], input }, { signal: new AbortController().signal }), /only the command group/);
    await assert.rejects(tool.execute({ argv: ["workspace", "list"], input: [] }, { signal: new AbortController().signal }), /JSON request object/);

    const failed = await tool.execute({ argv: ["fail", "now"] }, { signal: new AbortController().signal });
    assert.equal(failed.exitCode, 7);
    assert.match(failed.stderr, /expected failure/);

    const future = await tool.execute({ argv: ["future-capability", "execute"], input }, { signal: new AbortController().signal });
    assert.equal(future.exitCode, 0, "a prior rejection must not disable unrelated native actions");
    assert.equal(JSON.parse(future.stdout).url.endsWith("/future-capability/execute"), true);

    await assert.rejects(tool.execute({ argv: ["nul\0arg"] }, { signal: new AbortController().signal }), /literal string/);
    await release();
    await assert.rejects(tool.execute({ argv: [] }, { signal: new AbortController().signal }), /detached/);
  } finally {
    await release();
    rmSync(root, { recursive: true, force: true });
  }
});

test("detaching session services aborts an in-flight loop_exec HTTP request", async () => {
  const f = fixture();
  const root = mkdtempSync(join(tmpdir(), "loop-dsh-exec-cancel-"));
  const tokenFile = join(root, "exec.token");
  writeFileSync(tokenFile, "session-exec-token");
  f.request.loopEnv.LOOP_EXEC_TOKEN_FILE = tokenFile;

  let started!: () => void;
  const startedPromise = new Promise<void>(resolve => { started = resolve; });
  const fetchImpl: typeof fetch = (_input, init) => new Promise((_resolve, reject) => {
    started();
    init?.signal?.addEventListener("abort", () => reject(init.signal?.reason ?? new Error("aborted")));
  });

  const release = await configureHostSessionServices(f.agent, f.request, { loadMcpPlugin, fetchImpl });
  try {
    const pending = f.tools.get("loop_exec").execute({ argv: ["workspace", "info"] }, { signal: new AbortController().signal });
    const rejected = assert.rejects(pending, /detached/);
    await startedPromise;
    await release();
    await rejected;
  } finally {
    await release();
    rmSync(root, { recursive: true, force: true });
  }
});

test("loop_exec sends X-Loop-Execution-ID for only its current turn epoch", async () => {
  const f = fixture();
  const root = mkdtempSync(join(tmpdir(), "loop-dsh-exec-epoch-"));
  const tokenFile = join(root, "exec.token");
  writeFileSync(tokenFile, "session-exec-token");
  f.request.loopEnv.LOOP_EXEC_TOKEN_FILE = tokenFile;
  f.request.loopEnv.LOOP_EXEC_EXECUTION_ID = "stale-launch-epoch";

  const fetchImpl: typeof fetch = async (_input, init) => {
    const headers = new Headers(init?.headers);
    return new Response(JSON.stringify({ epoch: headers.get("x-loop-execution-id") }), { status: 200 });
  };

  let available = true;
  const changes: Array<{ phase: string; turnId: string; executionId?: string }> = [];
  f.request.updateExecutionTurn = async change => {
    changes.push(change);
    if (!available) throw new Error("daemon offline");
    return change.phase === "start" ? { executionId: `own-${change.turnId}` } : {};
  };

  const release = await configureHostSessionServices(f.agent, f.request, { loadMcpPlugin, fetchImpl });
  const execute = async () => JSON.parse((await f.tools.get("loop_exec").execute({ argv: ["workspace", "info"] }, { signal: new AbortController().signal })).stdout).epoch;
  const event = (type: string, turn: number) => f.listeners.get("session/event")!(f.agent.session, { type, data: { turn } });
  try {
    assert.equal(await execute(), null);
    event("turn/start", 1);
    await f.listeners.get("agent/pre-step")!({ agent: f.agent, turn: 1, signal: new AbortController().signal }, async () => ({ kind: "enter" }));
    assert.equal(await execute(), "own-1");
    available = false; assert.equal(await execute(), null, "failed renewal cannot borrow the previous epoch");
    available = true; event("turn/end", 1); assert.equal(await execute(), null);
    event("turn/start", 2); assert.equal(await execute(), "own-2");
    assert.equal(process.env.LOOP_EXEC_EXECUTION_ID, undefined);
    await release(); assert.ok(changes.some(c => c.phase === "end" && c.executionId === "own-2"));
  } finally { await release(); rmSync(root, { recursive: true, force: true }); }
});

function assertStrictJsonSchema(schema: unknown, path = "$"): void {
  assert.ok(schema && typeof schema === "object" && !Array.isArray(schema), `${path} must be a JSON Schema object`);
  const record = schema as Record<string, unknown>;
  if ("required" in record) {
    assert.ok(
      Array.isArray(record.required) && record.required.every((entry) => typeof entry === "string"),
      `${path}.required must be a string array (never a Draft-3 boolean)`,
    );
    if (record.properties && typeof record.properties === "object" && !Array.isArray(record.properties)) {
      for (const key of record.required as string[]) {
        assert.ok(
          Object.hasOwn(record.properties, key),
          `${path}.required entry "${key}" must exist in ${path}.properties`,
        );
      }
    }
  }
  if (record.properties && typeof record.properties === "object" && !Array.isArray(record.properties)) {
    for (const [key, propSchema] of Object.entries(record.properties as Record<string, unknown>)) {
      assertStrictJsonSchema(propSchema, `${path}.properties.${key}`);
    }
  }
  if (record.items && typeof record.items === "object" && !Array.isArray(record.items)) {
    assertStrictJsonSchema(record.items, `${path}.items`);
  }
}

test("all registered Loop tools expose strict JSON Schema parameters and outputs without property-level required booleans", async () => {
  const f = fixture();
  const release = await configureHostSessionServices(f.agent, f.request, { loadMcpPlugin });
  try {
    const loopExec = f.tools.get("loop_exec");
    const loopGuide = f.tools.get("loop_guide");
    assert.ok(loopExec, "loop_exec must be registered");
    assert.ok(loopGuide, "loop_guide must be registered");
    for (const [name, tool] of f.tools.entries()) {
      assertStrictJsonSchema(tool.parameters, `${name}.parameters`);
      assertStrictJsonSchema(tool.output.schema, `${name}.output.schema`);
    }
    assert.deepEqual(loopExec.parameters.required, ["argv"]);
    assert.equal("required" in loopExec.parameters.properties.argv, false);
    assert.deepEqual(loopGuide.parameters.required, ["topic"]);
    assert.equal("required" in loopGuide.parameters.properties.topic, false);
  } finally { await release(); }
});

test("loop_exec output is accepted by the installed DSH public JSON Schema validator", {
  skip: !process.env.DSH_TOOLS_MODULE && "Set DSH_TOOLS_MODULE to the installed @deepseek-ai/dsh-tools/lib/index.js for host compatibility validation",
}, async () => {
  const module = await import(pathToFileURL(process.env.DSH_TOOLS_MODULE!).href);
  const f = fixture();
  const release = await configureHostSessionServices(f.agent, f.request, { loadMcpPlugin });
  try {
    const tool = f.tools.get("loop_exec");
    const { parameters } = module.projectToolSchema(tool, true);
    module.assertSupportedJsonSchema(parameters);
    assert.deepEqual(parameters.required, ["argv"]);
    assert.equal(parameters.properties.input.type, "object");
    assert.equal(parameters.properties.input.additionalProperties, true);
    module.assertSupportedJsonSchema(tool.output.schema);
    assert.deepEqual(tool.output.schema.required, ["exitCode", "stdout", "stderr"]);
    assert.throws(() => module.assertSupportedJsonSchema({ type: "object", properties: { exitCode: { type: "number", required: true } } }), /required/);
  } finally { await release(); }
});
