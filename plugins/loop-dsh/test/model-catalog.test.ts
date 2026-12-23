import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigStore } from "../src/config.js";
import { LOOP_REQUEST_TIMEOUT_MS, LOOP_RETRY_POLICY, LoopModelCatalog } from "../src/model-catalog.js";
import type { DshAgentHandle, RuntimeBridge } from "../src/runtime-bridge.js";

test("Loop model metadata uses public provider registration; requests retain exact session credentials", async () => {
  const dir = mkdtempSync(join(tmpdir(),"loop-model-catalog-")), configStore = new ConfigStore(dir);
  configStore.update(c => ({...c,binding:{serverUrl:"https://loop.example",workspaceId:"ws",agentId:"agt",agentName:"DSH",machineId:"mac",machineName:"Mac",isSuperAgent:true}}));
  const registered = new Map<string,any>();
  let hook!: (...args:any[])=>Headers;
  let entries: Record<string, unknown>[] = [{id:"profile",name:"My model",modelProfileId:"profile",model:"deepseek-v4-pro",wireApi:"openai",contextWindow:64000}];
  let connected = true;
  const contexts = new Map([["session-one", {loopEnv:{LOOP_DSH_MCP_TOKEN:"one-token"}}], ["session-two", {loopEnv:{LOOP_DSH_MCP_TOKEN:"two-token"}}]]);
  const receipt = {schemaVersion:1,desktopApiVersion:2,pid:process.pid,instanceId:"test",baseUrl:"http://127.0.0.1:12345",controlToken:"private-control"};
  const providers = {register(route:string,profile:unknown) { registered.set(route,profile); const release=()=>{registered.delete(route);};release.replace=(next:unknown)=>{registered.set(route,next);};return release;}};
  const catalog = new LoopModelCatalog({configStore,resolveReceipt:async()=>receipt,
    sessionUnavailableReason:id=>id==="foreign"?"this session belongs to a different Loop Agent or workspace":undefined,
    bridge:{get isConnected(){return connected;},currentDaemonInstanceId:"test",getSessionContext:id=>contexts.get(id)} as Pick<RuntimeBridge,"isConnected"|"currentDaemonInstanceId"|"getSessionContext">,
    ctx:{get:name=>name==="piAiProviders"?providers:name==="agents"?{get:(id:string)=>id==="child"?{session:{header:{parentSession:"session-one"}}}:undefined}:undefined,
      on:(name,listener,options)=>{assert.equal(name,"llm-pi-ai/request-headers");assert.equal(options?.global,true);hook=listener;return()=>{};}},
    fetchImpl:async(url,options)=>{assert.match(String(url),/127\.0\.0\.1:12345.*catalog\?kind=models/);assert.equal(new Headers(options?.headers).get("X-Loop-Control-Token"),"private-control");return Response.json({entries});}
  });
  try {
    await catalog.refresh();
    assert.equal(registered.size,1);
    const [route,profile]=[...registered][0]!;
    assert.equal(profile.displayName,"Loop · My model");
    assert.equal(profile.models[0].name,"My model (deepseek-v4-pro)");
    assert.equal(profile.models[0].contextWindow,64000);
    assert.deepEqual(profile.models[0].input,["text","image"],"Loop omits inputModalities, so image input must be declared for the model picker and pi-ai");
    assert.equal(profile.streamIdleTimeoutMs,300000,"Loop model profiles keep the five-minute stream idle default");
    assert.equal(profile.timeoutMs,LOOP_REQUEST_TIMEOUT_MS);
    assert.equal(profile.timeoutMs,600000);
    assert.deepEqual(profile.retryPolicy,LOOP_RETRY_POLICY,"Loop's slow upstream timeouts must not chain the default five retries");
    assert.deepEqual(profile.retryPolicy,{
      mode:"normal",maxRetries:1,
      retryableCodes:["EMPTY_RESPONSE","INVALID_TOOL_ARGUMENTS","RATE_LIMIT","SERVER","TRANSPORT"],
    });
    assert.equal(profile.reasoning,"high","Loop DeepSeek routes default to High reasoning effort");
    assert.doesNotMatch(JSON.stringify(profile),/private-control|one-token|two-token/);
    const agent={session:{id:"session-one"},model:{current:()=>({provider:route,model:"deepseek-v4-pro"})}} as DshAgentHandle;
    assert.deepEqual(catalog.selection(agent),{modelProfileId:"profile",model:"deepseek-v4-pro"});
    const headersFor=(id:string,baseURL=profile.baseURL)=>{const headers=new Headers();return hook({provider:route,model:"deepseek-v4-pro",sessionId:id,baseURL},headers,()=>headers);};
    assert.equal(headersFor("session-one").get("Authorization"),"Bearer one-token");
    assert.equal(headersFor("session-two").get("Authorization"),"Bearer two-token");
    assert.equal(headersFor("session-one").get("X-Loop-Model-Profile-ID"),"profile");
    assert.equal(headersFor("child").get("X-Loop-Host-Session-ID"),"session-one");
    assert.equal(headersFor("child").get("X-Loop-Model-Session-ID"),"child");
    assert.equal(headersFor("session-one").get("X-Loop-Model-Session-ID"),"session-one");
    assert.equal(headersFor("session-one").get("X-Loop-Model-ID"),"deepseek-v4-pro");
    assert.throws(()=>headersFor("unknown"),/not ready/);
    assert.throws(()=>headersFor("foreign"),/different Loop Agent or workspace.*Start a new session or select a model outside Loop/);
    assert.throws(()=>headersFor("session-one","https://attacker.example"),/changed/);
    entries[0]!.chatCompletionsCompatibilityProfile = {
      id:"chat_completions_deepseek_v4_thinking_v1",supports_store_false:false,
      output_token_field:"max_tokens",assistant_tool_call_reasoning_replay:"required",
      reasoning_effort_map:{low:"high",high:"high",max:"max"},
    };
    await catalog.refresh();
    const updated = registered.get(route).models[0];
    assert.equal(updated.compat.supportsStore,false);
    assert.equal(updated.compat.maxTokensField,"max_tokens");
    assert.equal(updated.compat.requiresReasoningContentOnAssistantMessages,true);
    assert.equal(updated.compat.supportsDeveloperRole,false);
    assert.equal(updated.compat.supportsStrictMode,false);
    assert.equal(updated.compat.thinkingFormat,"openai","Loop rejects the top-level thinking object sent by the deepseek format");
    assert.deepEqual(updated.reasoningEfforts,{low:"high",high:"high",max:"max"});
    delete entries[0]!.chatCompletionsCompatibilityProfile;
    await catalog.refresh();
    assert.equal(registered.get(route).models[0].compat,undefined,"metadata replacement must not retain the previous wire contract");
    connected=false;
    assert.throws(()=>headersFor("session-one"),/changed/);
    await catalog.refresh();assert.equal(registered.size,0);
    connected=true;await catalog.refresh();assert.equal(registered.size,1);
    entries=[];await catalog.refresh();assert.equal(registered.size,0);
    assert.throws(()=>catalog.selection(agent),/unavailable/);
  } finally {catalog.dispose();rmSync(dir,{recursive:true,force:true});}
});

test("LoopModelCatalog falls back cleanly to ctx.llm + @deepseek-ai/dsh-llm-pi-ai on DSH 0.2.2-rc.5", async () => {
  const dir = mkdtempSync(join(tmpdir(), "loop-model-catalog-022-"));
  const configStore = new ConfigStore(dir);
  configStore.update(c => ({ ...c, binding: { serverUrl: "https://loop.example", workspaceId: "ws", agentId: "agt", agentName: "DSH", machineId: "mac", machineName: "Mac", isSuperAgent: true } }));
  const receipt = { schemaVersion: 1, desktopApiVersion: 2, pid: process.pid, instanceId: "test", baseUrl: "http://127.0.0.1:12345", controlToken: "ctrl" };
  let activeSnapshot: Record<string, any> = {};
  let configurableCalls = 0;
  const llm = {
    registerConfigurableProviders() { configurableCalls++; return { replace() {} }; },
    registerModelDiscovery() { return () => {}; },
    registerAdapter(routes: string[]) {
      return { replace(nextRoutes: string[]) { routes = nextRoutes; } };
    },
  };
  const fakePiAi = {
    apply(innerCtx: any, config: { providers: { get(): Record<string, any> } }) {
      innerCtx.llm.registerConfigurableProviders([]);
      innerCtx.llm.registerModelDiscovery("ns", () => {});
      activeSnapshot = { ...config.providers.get() };
      let handle = Object.keys(activeSnapshot).length ? innerCtx.llm.registerAdapter(Object.keys(activeSnapshot), {}) : undefined;
      innerCtx.on("loader/volatile-update", () => {
        activeSnapshot = { ...config.providers.get() };
        const keys = Object.keys(activeSnapshot);
        if (!handle && keys.length) handle = innerCtx.llm.registerAdapter(keys, {});
        else handle?.replace(keys);
      });
    },
  };
  let entries: Record<string, unknown>[] = [{ id: "p1", name: "GPT", modelProfileId: "p1", model: "gpt-test", wireApi: "openai" }];
  const catalog = new LoopModelCatalog({
    configStore,
    resolveReceipt: async () => receipt,
    loadPiAiPlugin: async () => fakePiAi,
    bridge: { isConnected: true, currentDaemonInstanceId: "test", getSessionContext: () => ({ loopEnv: { LOOP_DSH_MCP_TOKEN: "tok" } } as any) },
    ctx: {
      get: name => (name === "llm" ? llm : undefined),
      on: () => () => {},
    },
    fetchImpl: async () => Response.json({ entries }),
  });
  try {
    await catalog.refresh();
    assert.equal(configurableCalls, 0, "fallback must not collide with built-in configurable providers");
    const routes = Object.keys(activeSnapshot);
    assert.equal(routes.length, 1);
    assert.equal(activeSnapshot[routes[0]!].displayName, "Loop · GPT");
    entries = [];
    await catalog.refresh();
    assert.deepEqual(Object.keys(activeSnapshot), []);
  } finally {
    catalog.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});
