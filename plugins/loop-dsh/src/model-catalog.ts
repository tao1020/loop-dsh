import { createHash } from "node:crypto";
import type { ConfigStore } from "./config.js";
import type { DaemonReceipt } from "./daemon-manager.js";
import { resolvePiAiProviders, type PiAiRegistration } from "./pi-ai-compat.js";
import type { CordisLikeContext, DshAgentHandle, RuntimeBridge } from "./runtime-bridge.js";

export interface LoopModelSelection { modelProfileId?: string; model: string }
interface ModelEntry extends LoopModelSelection {
  id: string; name: string; wireApi: string; inputModalities?: string[]; contextWindow?: number;
  chatCompletionsCompatibilityProfile?: {
    id: string; supports_store_false: boolean; output_token_field: string;
    assistant_tool_call_reasoning_replay: string; reasoning_effort_map: Record<string, string>;
  };
}

/** DSH provider prefix for Loop-managed models. A selected Loop model needs
 * this session's short-lived Loop credential, which only a daemon admission
 * installs; the route name itself carries no authority.
 */
export const LOOP_MODEL_PROVIDER_PREFIX = "loop-model-";

export function isLoopModelProvider(provider: string | undefined): boolean {
  return typeof provider === "string" && provider.startsWith(LOOP_MODEL_PROVIDER_PREFIX);
}

/** Loop's hosted gateway can wait minutes for a first token; keep DSH's pi-ai default five-minute idle watchdog. */
export const LOOP_STREAM_IDLE_TIMEOUT_MS = 300_000;

/** Keep the OpenAI SDK's header-wait timeout (10 minutes) above the idle watchdog so the watchdog owns a stalled call. */
export const LOOP_REQUEST_TIMEOUT_MS = 600_000;

/**
 * Keep DSH's normal retry codes except TIMEOUT: a stalled call has already
 * consumed its time budget. Explicit HTTP 504 errors still count as SERVER.
 */
export const LOOP_RETRY_POLICY = Object.freeze({
  mode: "normal" as const,
  maxRetries: 1,
  retryableCodes: ["EMPTY_RESPONSE", "INVALID_TOOL_ARGUMENTS", "RATE_LIMIT", "SERVER", "TRANSPORT"],
});

/** UI metadata only. The native admission supplies a model ID to Loop; Loop
 * owns authorization, credentials and execution through its existing Process.
 * No model inventory or provider configuration is inserted into prompts.
 */
export class LoopModelCatalog {
  private readonly routes = new Map<string, { entry: ModelEntry; release: PiAiRegistration }>();
  private readonly disposeHeaders?: () => void;
  private timer?: NodeJS.Timeout;
  private receipt?: DaemonReceipt;
  private boundIdentity?: string;
  private refreshWork?: Promise<void>;
  private disposed = false;
  lastError?: string;

  constructor(private readonly options: {
    ctx: CordisLikeContext;
    configStore: ConfigStore;
    bridge: Pick<RuntimeBridge, "isConnected" | "currentDaemonInstanceId" | "getSessionContext">;
    resolveReceipt(): Promise<DaemonReceipt | null>;
    fetchImpl?: typeof fetch;
    loadPiAiPlugin?: () => Promise<unknown>;
    sessionUnavailableReason?: (sessionId: string) => string | undefined;
  }) {
    this.disposeHeaders = options.ctx.on?.("llm-pi-ai/request-headers", (call: {provider:string;model:string;sessionId?:string;baseURL:string}, headers:Headers, next:()=>Headers) => {
      if (!isLoopModelProvider(call.provider)) return next();
      const route = this.routes.get(call.provider), receipt = this.receipt;
      if (this.disposed || !route || !receipt || this.identity() !== this.boundIdentity || call.model !== route.entry.model ||
          call.baseURL !== this.baseURL(receipt)) throw new Error("This Loop model connection changed. Reconnect Loop and select the model again.");
      let id = call.sessionId ?? "";
      const seen = new Set<string>();
      const agents = this.options.ctx.get ? this.options.ctx.get("agents") as CordisLikeContext["agents"] : this.options.ctx.agents;
      let unavailableReason: string | undefined;
      let context = this.options.bridge.getSessionContext(id);
      while (!context && id && !seen.has(id)) {
        unavailableReason ??= this.options.sessionUnavailableReason?.(id);
        seen.add(id);
        id = agents?.get?.(id)?.session.header?.parentSession ?? "";
        context = this.options.bridge.getSessionContext(id);
      }
      if (!context?.loopEnv.LOOP_DSH_MCP_TOKEN) {
        unavailableReason ??= id ? this.options.sessionUnavailableReason?.(id) : undefined;
        if (unavailableReason) {
          throw new Error(`The selected Loop model cannot be used in this session: ${unavailableReason}. Start a new session or select a model outside Loop.`);
        }
        throw new Error("The selected Loop model is not ready in this session. Check the Loop connection and retry.");
      }
      headers.set("Authorization", `Bearer ${context.loopEnv.LOOP_DSH_MCP_TOKEN}`);
      headers.set("X-Loop-Control-Token", receipt.controlToken);
      headers.set("X-Loop-Host-Session-ID", id);
      headers.set("X-Loop-Model-Profile-ID", route.entry.modelProfileId ?? "");
      headers.set("X-Loop-Model-ID", route.entry.model);
      headers.set("X-Loop-Model-Session-ID", call.sessionId ?? "");
      return next();
    }, { global: true });
    this.timer = setInterval(() => { void this.refresh(); }, 30_000);
    this.timer.unref?.();
    void this.refresh();
  }

  private identity(): string | undefined {
    const config = this.options.configStore.read(), binding = config.binding;
    if (this.disposed || config.enabled === false || !binding || !this.options.bridge.isConnected) return;
    return JSON.stringify([config.connectionGeneration, binding.serverUrl, binding.workspaceId, binding.agentId, this.options.bridge.currentDaemonInstanceId]);
  }

  private baseURL(receipt: DaemonReceipt): string {
    return `${receipt.baseUrl}/api/local/v1/runtimes/deepseek-harness/models/v1`;
  }

  selection(agent: DshAgentHandle): LoopModelSelection | undefined {
    const selected = agent.model?.current?.() as { provider?: string; model?: string } | undefined;
    if (!selected?.provider?.startsWith("loop-model-")) return;
    const entry = this.routes.get(selected.provider)?.entry;
    if (!entry || selected.model !== entry.model || this.identity() !== this.boundIdentity) {
      throw new Error("The selected Loop model is unavailable. Reconnect Loop or select another model.");
    }
    return { ...(entry.modelProfileId ? { modelProfileId: entry.modelProfileId } : {}), model: entry.model };
  }

  refresh(): Promise<void> {
    if (this.refreshWork) return this.refreshWork;
    this.refreshWork = this.read().finally(() => { this.refreshWork = undefined; });
    return this.refreshWork;
  }

  private async read(): Promise<void> {
    const identity = this.identity();
    if (!identity) { this.clear(); this.lastError = undefined; return; }
    if (identity !== this.boundIdentity) this.clear();
    try {
      const receipt = await this.options.resolveReceipt();
      if (!receipt || receipt.instanceId !== this.options.bridge.currentDaemonInstanceId) throw new Error("Loop daemon changed");
      const response = await (this.options.fetchImpl ?? fetch)(`${receipt.baseUrl}/api/local/v1/runtimes/deepseek-harness/catalog?kind=models`, {
        headers: { "X-Loop-Control-Token": receipt.controlToken }, redirect: "error", signal: AbortSignal.timeout(12_000),
      });
      if (!response.ok) throw new Error("Loop model catalog is unavailable");
      const page = await response.json() as { entries?: ModelEntry[] };
      if (!Array.isArray(page.entries)) throw new Error("Invalid Loop model catalog");
      if (this.identity() !== identity) return;
      const providers = await resolvePiAiProviders(this.options.ctx, this.options.loadPiAiPlugin);
      if (!providers) throw new Error("The DSH pi-ai provider plugin is unavailable");
      if (this.identity() !== identity) return;
      const binding = this.options.configStore.read().binding!;
      const retained = new Set<string>();
      for (const entry of page.entries) {
        const api = ({ openai: "openai-completions", responses: "openai-responses", anthropic: "anthropic-messages" } as Record<string,string>)[entry.wireApi];
        if (!entry.id || !entry.model || !api) throw new Error("Invalid Loop model metadata");
        const route = `loop-model-${createHash("sha256").update(JSON.stringify([binding.serverUrl,binding.workspaceId,binding.agentId,entry.id])).digest("hex").slice(0,24)}`;
        // The loopback URL cannot identify the upstream protocol. Translate
        // MaaS's existing wire contract into the host's public adapter settings.
        const contract = entry.wireApi === "openai" ? entry.chatCompletionsCompatibilityProfile : undefined;
        const compatibility = contract ? {
          compat: {
            supportsStore: contract.supports_store_false,
            maxTokensField: contract.output_token_field,
            requiresReasoningContentOnAssistantMessages: contract.assistant_tool_call_reasoning_replay === "required",
            // The DeepSeek profile accepts reasoning_effort only; pi-ai's
            // "deepseek" thinking format would also send top-level thinking,
            // which MaaS preflight rejects for chat_completions.
            ...(contract.id === "chat_completions_deepseek_v4_thinking_v1" ? {
              // "deepseek" sends a top-level `thinking` object, which Loop's
              // resolver rejects as an unknown field. "openai" expresses the
              // same reasoning request as the standard `reasoning_effort`
              // field that Loop already accepts.
              thinkingFormat: "openai", supportsDeveloperRole: false, supportsStrictMode: false,
            } : {}),
          },
          ...(Object.keys(contract.reasoning_effort_map).length ? { reasoningEfforts: contract.reasoning_effort_map } : {}),
        } : {};
        // A profile name may describe its provider (and be shared by several
        // models). Keep the actual model visible without changing its route.
        const modelName = entry.name && entry.name !== entry.model ? `${entry.name} (${entry.model})` : entry.model;
        const profile = { displayName: `Loop · ${entry.name || entry.model}`, api, baseURL:this.baseURL(receipt),
          // Loop forwards to upstream providers through its own gateway, whose
          // first token can take far longer than pi-ai's five-minute default.
          streamIdleTimeoutMs: LOOP_STREAM_IDLE_TIMEOUT_MS,
          timeoutMs: LOOP_REQUEST_TIMEOUT_MS,
          retryPolicy: LOOP_RETRY_POLICY,
          // Each model gets its own route, so the DeepSeek routes can default
          // to High without changing the other Loop models' default effort.
          ...(/deepseek/i.test(`${entry.id} ${entry.model}`) ? { reasoning: "high" } : {}),
          models: [{ id:entry.model, name:modelName,
          ...compatibility,
          ...(entry.contextWindow && entry.contextWindow > 0 ? {contextWindow:entry.contextWindow} : {}),
          // Loop's profile omits input_modalities for most models. Declaring
          // text+image is what lets DSH send images at all; a gateway that
          // cannot serve them refuses per request instead of failing silently.
          input: entry.inputModalities?.length ? entry.inputModalities : ["text", "image"] }] };
        const previous = this.routes.get(route);
        if (previous) { previous.release.replace(profile); previous.entry = entry; }
        else this.routes.set(route,{entry, release:providers.register(route,profile)});
        retained.add(route);
      }
      for (const [route, value] of this.routes) if (!retained.has(route)) { value.release(); this.routes.delete(route); }
      this.receipt = receipt;
      this.boundIdentity = identity;
      this.lastError = undefined;
    } catch {
      if (this.identity() === identity) this.lastError = "Loop models could not be loaded. Check the Loop connection or refresh its model configuration.";
    }
  }

  private clear(): void {
    for (const value of this.routes.values()) value.release();
    this.routes.clear(); this.receipt = undefined; this.boundIdentity = undefined;
  }

  dispose(): void {
    this.disposed = true;
    if (this.timer) clearInterval(this.timer);
    this.disposeHeaders?.();
    this.clear();
  }
}
