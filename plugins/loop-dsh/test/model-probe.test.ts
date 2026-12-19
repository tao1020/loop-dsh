import assert from "node:assert/strict";
import test from "node:test";
import { runModelProbe } from "../src/model-probe.js";
import type { DshAgentHandle } from "../src/runtime-bridge.js";

function fixture() {
  const route = { provider: `loop-model-${"a".repeat(24)}`, model: "example" };
  const agent = { session: { id: "private-id" }, model: { current: () => route } } as unknown as DshAgentHandle;
  const tools = Array.from({ length: 21 }, (_, i) => ({
    name: `private-${i}`, description: "private-description", parameters: {}, execute: () => assert.fail(),
  }));
  const requests: any[] = [];
  const llm: { stream(request: any): AsyncIterable<unknown> } = {
    async *stream(request) {
      requests.push(request);
      yield { type: "reasoning-delta", text: "private" };
      yield { type: "text-delta", text: "OK" };
      yield { type: "finish", reason: { kind: "stop" } };
    },
  };
  const ctx = { agents: { get: () => agent }, get: (key: string) => key === "llm" ? llm : {
    getAll(scope: object) { assert.equal(scope, agent); return tools; },
  } };
  const controller = new AbortController();
  return { ctx, agent, controller, llm, tools, requests, route };
}

test("rotating triples, scoped schemas only, no history or output in report", async () => {
  const { ctx, agent, controller, requests } = fixture();
  const result = await runModelProbe(ctx, agent, controller.signal);
  assert.equal(result.completed, 30);
  assert.deepEqual(requests.slice(0, 9).map(r => r.tools.length), [0,10,21,10,21,0,21,0,10]);
  for (const r of requests) {
    assert.equal(r.sessionId, agent.session.id);
    assert.equal(r.messages.length, 1);
    assert.deepEqual(r.messages, requests[0].messages);
    assert.ok(r.tools.every((t: object) => !("execute" in t)));
  }
  assert.ok(result.groups.every(g => g.successRate === 1 && g.successes === 10 && g.medianFirstTextMs !== null));
  assert.doesNotMatch(JSON.stringify(result), /private|OK/);
});

test("reject non-Loop routes and stop on selection or visibility changes", async () => {
  const { ctx, agent, controller, route, tools, requests } = fixture();
  const run = (change?: () => void) => runModelProbe(ctx, agent, controller.signal, change);
  assert.equal((await run(() => { route.model = "other"; })).stoppedReason, "model-changed");
  assert.equal((await run(() => { tools.pop(); })).stoppedReason, "tools-changed");
  route.provider = "other";
  await assert.rejects(run(), /Loop model/);
  assert.equal(requests.length, 2);
});

test("tool proposals, empty completions and thrown errors never count as successful", async () => {
  const { ctx, agent, controller, llm } = fixture();
  llm.stream = async function* ({ tools }) {
    if (!tools.length) throw new Error("private-error");
    yield { type: "reasoning-delta", text: "private" };
    if (tools.length === 10) yield { type: "tool-call-delta", argumentsDelta: "private" };
    yield { type: "finish", reason: { kind: "stop" } };
  };
  const result = await runModelProbe(ctx, agent, controller.signal);
  assert.deepEqual(result.samples.slice(0, 3).map(s => s.status), ["error", "tool-call", "empty"]);
  assert.ok(result.groups.every(g => g.successRate === 0 && g.medianFirstTextMs === null));
  assert.doesNotMatch(JSON.stringify(result), /private/);
});

test("deadline and caller cancellation bound even non-cooperative streams", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { ctx, agent, controller, llm, requests } = fixture();
  llm.stream = async function* (request) {
    requests.push(request);
    if (requests.length === 2) controller.abort();
    await new Promise(() => {});
  };
  const pending = runModelProbe(ctx, agent, controller.signal);
  t.mock.timers.tick(90_000);
  const result = await pending;
  assert.deepEqual(result.samples.map(s => s.status), ["timeout", "cancelled"]);
  assert.equal(result.completed, 1);
  assert.ok(result.cancelled && requests.every(r => r.signal.aborted));
});

test("structured permanent failures stop after one sample without exposing details", async () => {
  for (const [failure, expected] of [
    [{ code: "AUTH" }, "authentication"], [{ status: 403 }, "authentication"],
    [{ code: "INVALID_REQUEST" }, "invalid-request"], [{ code: "INVALID_CONFIG" }, "configuration"],
    [{ code: "REQUEST_HEADERS" }, "configuration"],
  ] as const) {
    const { ctx, agent, controller, llm } = fixture();
    llm.stream = async function* () {
      if (expected === "configuration") throw Object.assign(new Error("private"), failure);
      yield { type: "finish", reason: { kind: "error", failure: { ...failure, message: "private" } } };
    };
    const result = await runModelProbe(ctx, agent, controller.signal);
    assert.equal(result.completed, 1);
    assert.equal(result.stoppedReason, expected);
    assert.doesNotMatch(JSON.stringify(result), /private/);
  }
});

test("TIMEOUT and explicit 504 count as timeouts; SERVER text alone is ambiguous", async () => {
  const { ctx, agent, controller, llm } = fixture();
  llm.stream = async function* ({ tools }) {
    if (!tools.length) throw Object.assign(new Error("private"), { code: "TIMEOUT" });
    const failure = { code: "SERVER", status: tools.length === 10 ? 504 : undefined, message: "504 AUTH" };
    yield { type: "finish", reason: { kind: "error", failure } };
  };
  const result = await runModelProbe(ctx, agent, controller.signal);
  assert.deepEqual(result.groups.map(g => g.timeouts), [10, 10, 0]);
  assert.deepEqual(result.samples.slice(0, 3).map(s => s.status), ["timeout", "gateway-504", "error"]);
});
