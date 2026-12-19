import { join } from "node:path";

import { LoopDshService, type LoopDshServiceOptions } from "./service.js";
import type { CordisLikeContext } from "./runtime-bridge.js";
import { CONNECTION_UI_CHANNEL, ConnectionUiController, type UiRpcResult } from "./connection-ui.js";
import { installLoopModelFetch } from "./loop-model-fetch.js";
import { installModelTimeoutHint } from "./model-timeout-hint.js";
import { registerModelProbe } from "./model-probe-command.js";

export * from "./config.js";
export * from "./daemon-manager.js";
export * from "./local-turn-sync.js";
export * from "./oauth-bootstrap.js";
export * from "./runtime-bridge.js";
export * from "./service.js";
export * from "./connection-ui.js";

export const name = "loop-dsh";
// sessionController is optional and read through ctx.get by the adapter;
// current Cordis inject entries are all required service names.
export const inject = ["agents", "sessions", "systemPrompt"];

export interface CordisPluginConfig {
  stateDir?: string;
  loopServerUrl?: string;
  loopConfigDir?: string;
  loopBinaryPath?: string;
  autoDownloadBinary?: boolean;
}

export interface DshPluginContext extends CordisLikeContext {
  emit?(event: "api-session/error", sessionId: string, message: string): void;
  profileContext?: {
    name?: string;
    home?: string;
  };
  provide?(serviceName: string, value: unknown): void;
  effect?(setup: () => () => void | Promise<void>, label?: string): void;
  inject?(names: string[], callback: (ctx: DshPluginContext) => void): unknown;
  extend?(meta: { webServer: unknown }): DshPluginContext;
}

export function apply(ctx: DshPluginContext, config: CordisPluginConfig = {}): void {
  const profile = (ctx.get ? ctx.get("profileContext") : ctx.profileContext) as DshPluginContext["profileContext"];
  const profileHome = profile?.home?.trim();
  const stateDir =
    config.stateDir?.trim() || process.env.LOOP_DSH_STATE_DIR?.trim() ||
    (profileHome ? join(profileHome, "loop-dsh") : undefined);

  const options: LoopDshServiceOptions = {
    stateDir,
    loopServerUrl: config.loopServerUrl || undefined,
    loopConfigDir: config.loopConfigDir || undefined,
    loopBinaryPath: config.loopBinaryPath || undefined,
    autoDownloadBinary: config.autoDownloadBinary,
    dshHome: profileHome,
    cordisContext: ctx,
  };

  const service = new LoopDshService(options);
  ctx.provide?.("loopDsh", service);
  installModelTimeoutHint(ctx);

  const releaseLoopModelFetch = installLoopModelFetch();
  if (ctx.effect) ctx.effect(() => releaseLoopModelFetch, "loop-dsh: Loop model transport");

  void service.start();
  ctx.inject?.(["commands", "llm", "tools"], (scope) => {
    scope.effect?.(() => registerModelProbe(scope), "loop-dsh: model probe");
  });

  ctx.inject?.(["workspaceRegistry"], () => {
    void service.restoreWorkspaceMemberships().catch(error => console.warn(`[loop-dsh] Workspace placement: ${error}`));
  });

  let modelCatalogAttached = false;
  const attachModels = (modelContext: DshPluginContext) => {
    if (modelCatalogAttached) return;
    modelCatalogAttached = true;
    const dispose = service.attachModelCatalog(modelContext);
    modelContext.effect?.(() => () => { modelCatalogAttached = false; dispose(); }, "loop-dsh: Loop model catalog");
  };
  ctx.inject?.(["piAiProviders"], attachModels);
  ctx.inject?.(["llm"], (llmContext) => {
    queueMicrotask(() => {
      if (!modelCatalogAttached) attachModels(llmContext);
    });
  });

  ctx.inject?.(["connection", "webServer"], (uiContext) => {
    const controller = new ConnectionUiController(service);
    // rc.5 reads owner.webServer inside the Connection RPC getter's scope.
    // Carry our injected server into that scope without reconfiguring Connection.
    const rpcContext = uiContext.extend?.({ webServer: uiContext.get?.("webServer") }) ?? uiContext;
    const connection = rpcContext.get?.("connection") as {
      rpc: { handle(channel: string, handler: (endpoint: string, payload: unknown, signal: AbortSignal, peer: { principal?: { kind?: string } }) => Promise<UiRpcResult>): unknown };
    };
    connection.rpc.handle(CONNECTION_UI_CHANNEL, (endpoint, payload, signal, peer) => controller.handle(endpoint, payload, peer, signal));
    uiContext.effect?.(() => () => controller.dispose(), "loop-dsh: connection UI");
  });

  ctx.effect?.(() => {
    return () => service.dispose();
  }, "loop-dsh: lifecycle");
}

export default {
  name,
  inject,
  apply,
};
