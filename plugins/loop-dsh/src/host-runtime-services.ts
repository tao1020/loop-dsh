import { loopGuides } from "./capability-guide.js";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isAbsolute } from "node:path";

import type { DshAgentHandle, SessionOpenRequest } from "./runtime-bridge.js";
import { createLocalExecutionEpoch } from "./local-execution-epochs.js";
import { LOOP_REQUEST_TIMEOUT_MS, LOOP_RETRY_POLICY, LOOP_STREAM_IDLE_TIMEOUT_MS } from "./model-catalog.js";
import { mcpPluginSupportsOnDemand, resolvePiAiProviders } from "./pi-ai-compat.js";

type Dispose = () => void | Promise<void>;

interface HostServices {
  get(name: string): any;
  on(event: string, listener: (...args: any[]) => any, options?: { global?: boolean }): Dispose;
  plugin(plugin: unknown, config: unknown): Promise<{ dispose(): Promise<void> }>;
}

/** Keep launch credentials in the owning session's registrations, never process.env. */
export async function configureHostSessionServices(
  agent: DshAgentHandle,
  request: SessionOpenRequest,
  options: { loadMcpPlugin?: () => Promise<unknown>; loadPiAiPlugin?: () => Promise<unknown>; fetchImpl?: typeof fetch } = {},
): Promise<Dispose> {
  const ctx = agent.ctx as unknown as HostServices;
  const fetchImpl = options.fetchImpl ?? fetch;
  const disposers: Dispose[] = [];
  const lifetime = new AbortController();
  const executions = new Set<Promise<unknown>>();
  let disposal: Promise<void> | undefined;
  const dispose = () => disposal ??= (async () => {
    lifetime.abort(new Error("Loop session services have been detached"));
    const errors: unknown[] = [];
    for (const release of disposers.splice(0).reverse()) {
      try { await release(); } catch (error) { errors.push(error); }
    }
    await Promise.allSettled([...executions]);
    if (errors.length) throw new AggregateError(errors, "Could not release all Loop session services");
  })();
  const assertActive = () => {
    if (lifetime.signal.aborted) throw lifetime.signal.reason;
  };
  try {
    const executionEpoch = request.updateExecutionTurn ? createLocalExecutionEpoch(agent, request.updateExecutionTurn) : undefined;
    if (executionEpoch) disposers.push(() => executionEpoch.dispose());
    const prompt = ctx.get("systemPrompt");
    for (const [name, order, text] of [
      ["loop-base", 600, request.baseInstructions],
      ["loop-developer", 610, request.developerInstructions],
    ] as const) {
      if (text) disposers.push(prompt.section({ name, order, text, interpolate: false }));
    }

    const env = { ...request.loopEnv };
    if (env.LOOP_DSH_MCP_URL) {
      assertLoopbackURL(env.LOOP_DSH_MCP_URL, "Loop MCP");
      if (!env.LOOP_DSH_MCP_TOKEN) throw new Error("Loop MCP credential is missing");
      const moduleName = "@deepseek-ai/dsh-mcp-client";
      const mcp = await (options.loadMcpPlugin?.() ?? import(moduleName));
      const config = {
        transport: "streamable-http", serverName: "loop", url: env.LOOP_DSH_MCP_URL,
        headers: { Authorization: `Bearer ${env.LOOP_DSH_MCP_TOKEN}`, "X-Loop-Host-Session-ID": request.sessionId },
        failOnStartupError: true,
        ...(mcpPluginSupportsOnDemand(mcp) ? { toolLoading: "on-demand", catalogDescriptionMaxLength: 80 } : {}),
      };
      const fiber = await ctx.plugin(mcp, config);
      disposers.push(() => fiber.dispose());
    } else {
      throw new Error("Loop MCP HTTP configuration is missing; refusing an attached session without Loop tools");
    }

    const baseURL = env.LOOP_DSH_MODEL_BASE_URL;
    if (baseURL && request.provider !== "host-default") {
      const model = env.LOOP_DSH_MODEL_ID || request.model;
      const api = ({ openai: "openai-completions", responses: "openai-responses", anthropic: "anthropic-messages" } as Record<string, string>)[env.LOOP_DSH_MODEL_WIRE_API || ""];
      if (!model || !api) throw new Error("Loop model binding is missing a supported wire API or model");
      const providers = await resolvePiAiProviders(ctx, options.loadPiAiPlugin);
      if (!providers) throw new Error("The DSH pi-ai provider plugin is required for an explicit Loop model binding");
      const route = `loop-${createHash("sha256").update(agent.session.id).digest("hex").slice(0, 24)}`;
      const key = env.LOOP_DSH_MODEL_API_KEY;
      const agents = ctx.get("agents");
      disposers.push(ctx.on("llm-pi-ai/request-headers", (call, headers: Headers, next: () => Headers) => {
        if (call.provider === route) {
          assertActive();
          if (call.baseURL !== baseURL) throw new Error("Loop model endpoint changed outside its binding");
          let caller = String(call.sessionId ?? "");
          const seen = new Set<string>();
          while (caller && caller !== agent.session.id && !seen.has(caller)) {
            seen.add(caller);
            caller = agents?.get?.(caller)?.session.header?.parentSession ?? "";
          }
          if (caller !== agent.session.id) throw new Error("Loop model binding belongs to a different session");
          if (key) headers.set(api === "anthropic-messages" ? "x-api-key" : "Authorization", api === "anthropic-messages" ? key : `Bearer ${key}`);
        }
        return next();
      }, { global: true }));
      disposers.push(providers.register(route, {
        displayName: "Loop session model", api, baseURL,
        streamIdleTimeoutMs: LOOP_STREAM_IDLE_TIMEOUT_MS,
        timeoutMs: LOOP_REQUEST_TIMEOUT_MS,
        retryPolicy: LOOP_RETRY_POLICY,
        models: [{ id: model }],
      }));
      if (!agent.model) throw new Error("DSH model selection is unavailable");
      const previous = agent.model.current?.() as Record<string, unknown> | undefined;
      agent.model.select({ provider: route, model, ...(request.reasoningEffort ? { reasoningEffort: request.reasoningEffort } : {}) });
      if (previous?.provider && previous.provider !== route && previous.model) disposers.push(() => {
        const current = agent.model?.current?.() as Record<string, unknown> | undefined;
        if (current?.provider === route) agent.model?.select(previous);
      });
    }

    if (env.LOOP_EXEC_BASE_URL && (env.LOOP_EXEC_TOKEN_FILE || env.LOOP_EXEC_BEARER_TOKEN)) {
      const execBaseURL = env.LOOP_EXEC_BASE_URL.replace(/\/+$/, "");
      assertLoopbackURL(execBaseURL, "Loop Exec");
      const tokenFile = env.LOOP_EXEC_TOKEN_FILE;
      const inlineToken = env.LOOP_EXEC_BEARER_TOKEN;
      const tools = ctx.get("tools");
      disposers.push(prompt.section({ name: "loop-tool-interface", order: 620, interpolate: false, text:
        "Loop manages remote workspace projects, tasks, schedules, knowledge, Agents, people and conversations through loop_exec and on-demand MCP tools. Local files, schedules, goals and subagents belong to DSH; their lookup results do not establish Loop resource state or absence. Discover resources through their owning domain: project, kb, workspace and others expose help/schema as needed. DSH list_agents describes local subagents, not Loop Agents. loop_guide offers optional capability guidance. Choose your workflow; unrelated local tasks need no Loop discovery."
      }));
      disposers.push(tools.register({
        name: "loop_guide",
        description: "Read optional Loop guidance for one relevant capability: discovery, resources, collaboration, delivery, or errors. Live action contracts remain in loop_exec help and schemas.",
        parameters: { type: "object", additionalProperties: false, required: ["topic"], properties: { topic: { type: "string", enum: Object.keys(loopGuides) } } },
        output: { schema: { type: "object", required: ["text"], properties: { text: { type: "string" } } }, render: (_args: unknown, result: unknown) => [{ type: "text", text: (result as { text: string }).text }] },
        async execute(value: unknown) {
          assertActive();
          const topic = (value as { topic?: unknown })?.topic;
          if (typeof topic !== "string" || !Object.hasOwn(loopGuides, topic)) throw new Error("Choose one Loop guide topic: discovery, resources, collaboration, delivery, or errors");
          return { text: loopGuides[topic as keyof typeof loopGuides] };
        },
      }));
      disposers.push(tools.register({
        name: "loop_exec",
        description: 'Call native Loop business APIs as this Agent. Domains include project (projects), task (assignments), scheduled-message (Loop reminders), kb (knowledge), and workspace (Agents, people, channels). DSH schedule_* tools address local session jobs, not Loop scheduled-message resources. Discover all domains with argv:["--help"], actions with ["<domain>","--help"], and input with ["<domain>","<action>","--input-schema"]. Call {argv:[domain,action],input:{...}} with an object, not quoted JSON. Check exitCode. For complete inventories, follow hasMore/nextCursor and deliver the requested records, inline or in a linked file. Reading all pages does not make an abbreviated answer complete; label summaries and samples as partial. Loop owns permissions; messaging and memory use Loop MCP tools.',
        parameters: { type: "object", additionalProperties: false, required: ["argv"], properties: {
          argv: { type: "array", items: { type: "string" }, description: "Literal arguments after loop exec. When input is present, use exactly the command group and action." },
          input: { type: "object", additionalProperties: true, description: "Optional native action request object. Use the live --input-schema. Do not stringify this object or also put JSON in argv." },
        } },
        output: {
          schema: { type: "object", additionalProperties: false, required: ["exitCode", "stdout", "stderr"], properties: { exitCode: { type: "number" }, stdout: { type: "string" }, stderr: { type: "string" } } },
          render: (_args: unknown, result: unknown) => [{ type: "text", text: JSON.stringify(result) }],
        },
        async execute(value: unknown, execution: { signal: AbortSignal }) {
          assertActive();
          const signal = AbortSignal.any([execution.signal, lifetime.signal]);
          signal.throwIfAborted();
          const argv = (value as { argv?: unknown } | null)?.argv;
          if (!Array.isArray(argv) || argv.some(arg => typeof arg !== "string" || arg.includes("\0"))) throw new Error("argv must contain literal string arguments");
          const input = (value as { input?: unknown } | null)?.input;
          if (input !== undefined) {
            if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("input must be a JSON request object");
            if (argv.length !== 2 || argv.some(arg => !/^[a-z][a-z0-9-]*$/.test(arg))) throw new Error("With input, argv must contain only the command group and action; do not supply a second JSON request or schema flags");
          }

          const task = (async () => {
            const token = inlineToken?.trim() || await readExecToken(tokenFile);
            if (!token) throw new Error("Loop Exec credential is unavailable");
            signal.throwIfAborted();

            const helpRequest = parseExecHelpArgs(argv, input);
            if (helpRequest) {
              const url = new URL(`${execBaseURL}/help`);
              if (helpRequest.domain) url.searchParams.set("domain", helpRequest.domain);
              if (helpRequest.action) url.searchParams.set("action", helpRequest.action);
              if (helpRequest.mode) url.searchParams.set("mode", helpRequest.mode);
              const response = await fetchImpl(url.toString(), {
                method: "GET",
                redirect: "error",
                headers: { Authorization: `Bearer ${token}` },
                signal,
              });
              const body = await response.text();
              if (!response.ok) {
                return { exitCode: classifyExecHttpErrorExitCode(response.status, body), stdout: "", stderr: body };
              }
              return { exitCode: 0, stdout: body, stderr: "" };
            }

            if (argv.length < 2 || argv.length > 3) {
              return formatValidationExecError("usage: loop exec <domain> <action> [<json>]");
            }
            const [domain, action] = argv;
            if (argv.length === 3 && argv[2].trim().startsWith("--")) {
              return formatValidationExecError("unknown option");
            }

            let rawBody = "{}";
            let parsedPayload: Record<string, unknown> | undefined;
            if (input !== undefined) {
              rawBody = JSON.stringify(input);
              parsedPayload = input as Record<string, unknown>;
            } else if (argv.length === 3) {
              rawBody = argv[2].trim();
              if (!rawBody) {
                return formatValidationExecError("input-json must be one JSON value");
              }
              try {
                const decoded = JSON.parse(rawBody);
                if (decoded && typeof decoded === "object" && !Array.isArray(decoded)) {
                  parsedPayload = decoded as Record<string, unknown>;
                }
              } catch {
                return formatValidationExecError("input-json must be valid JSON");
              }
            }

            const executionId = await executionEpoch?.current(signal);
            signal.throwIfAborted();

            const headers: Record<string, string> = {
              Authorization: `Bearer ${token}`,
              "Content-Type": "application/json",
            };
            if (executionId) {
              headers["X-Loop-Execution-ID"] = executionId;
            }
            const replayKey = extractReplayKey(parsedPayload);
            if (replayKey) {
              headers["Idempotency-Key"] = replayKey;
              headers["X-Request-ID"] = replayKey;
            }

            const endpoint = `${execBaseURL}/${encodeURIComponent(domain)}/${encodeURIComponent(action)}`;
            const response = await fetchImpl(endpoint, {
              method: "POST",
              redirect: "error",
              headers,
              body: rawBody,
              signal,
            });
            const body = await response.text();
            if (!response.ok) {
              return { exitCode: classifyExecHttpErrorExitCode(response.status, body), stdout: "", stderr: body };
            }
            return { exitCode: 0, stdout: body, stderr: "" };
          })();

          executions.add(task);
          try {
            return await task;
          } catch (error) {
            if (signal.aborted) throw signal.reason;
            throw error;
          } finally {
            executions.delete(task);
          }
        },
      }));
    }
    return dispose;
  } catch (error) {
    try { await dispose(); } catch (cleanupError) { throw new AggregateError([error, cleanupError], "Loop session setup and cleanup failed"); }
    throw error;
  }
}

async function readExecToken(tokenFile: string | undefined): Promise<string> {
  if (!tokenFile || !isAbsolute(tokenFile)) return "";
  const raw = await readFile(tokenFile, "utf8");
  return raw.trim();
}

function parseExecHelpArgs(
  argv: string[],
  input: unknown,
): { domain?: string; action?: string; mode?: string } | null {
  if (input !== undefined) return null;
  if (argv.length === 0 || (argv.length === 1 && argv[0] === "--help")) {
    return { mode: "help" };
  }
  if (argv.length === 1 && argv[0] === "--error-schema") {
    return { mode: "error-schema" };
  }
  if (argv.length === 2 && argv[1] === "--help") {
    return { domain: argv[0], mode: "help" };
  }
  if (argv.length === 3 && argv[2] === "--help") {
    return { domain: argv[0], action: argv[1], mode: "help" };
  }
  if (argv.length === 3 && argv[2] === "--input-schema") {
    return { domain: argv[0], action: argv[1], mode: "input-schema" };
  }
  if (argv.length === 3 && argv[2] === "--output-schema") {
    return { domain: argv[0], action: argv[1], mode: "output-schema" };
  }
  return null;
}

function extractReplayKey(payload: Record<string, unknown> | undefined): string {
  if (!payload) return "";
  for (const field of ["idempotencyKey", "requestId"]) {
    const value = payload[field];
    if (typeof value === "string" && value.trim()) {
      return value.trim();
    }
  }
  return "";
}

function formatValidationExecError(problem: string): { exitCode: number; stdout: string; stderr: string } {
  return {
    exitCode: 2,
    stdout: "",
    stderr: JSON.stringify({ error: { code: "validation", problem } }),
  };
}

function classifyExecHttpErrorExitCode(status: number, body: string): number {
  try {
    const parsed = JSON.parse(body) as { error?: { code?: string } };
    switch (parsed?.error?.code) {
      case "validation": return 2;
      case "permission_denied": return 3;
      case "not_found": return 4;
      case "conflict": return 5;
      case "rate_limited": return 6;
      case "upstream_failure": return 7;
    }
  } catch {
    // Fall back to HTTP status mapping.
  }
  if (status === 400 || status === 422) return 2;
  if (status === 401 || status === 403) return 3;
  if (status === 404) return 4;
  if (status === 409) return 5;
  if (status === 429) return 6;
  return 1;
}

function assertLoopbackURL(value: string, label: string): void {
  const url = new URL(value);
  if (url.protocol !== "http:" || !["127.0.0.1", "[::1]"].includes(url.hostname) || url.username || url.password || url.hash) {
    throw new Error(`${label} must use a numeric HTTP loopback URL`);
  }
}
