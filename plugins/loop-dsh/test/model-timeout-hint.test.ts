import assert from "node:assert/strict";
import test from "node:test";
import { installModelTimeoutHint } from "../src/model-timeout-hint.js";

const timeout = { code: "UNKNOWN", message: "stream idle timeout after 300000ms" };

function fixture() {
  const listeners = new Map<string, (...args: any[]) => any>();
  const notices: string[] = [];
  installModelTimeoutHint({
    on(name, listener) {
      listeners.set(name, listener);
      return () => listeners.delete(name);
    },
    emit(name, id, message) {
      assert.equal(name, "api-session/error");
      assert.match(message, /手动切换到备用模型/);
      notices.push(id);
    },
  });
  function session(id: string) {
    const session = { id };
    const event = (type: string, data = {}) => listeners.get("session/event")!(session, { type, data });
    const attempt = (turn: number, provider = "loop-model-a", model = "a") => {
      const result = Promise.resolve(undefined);
      assert.equal(listeners.get("agent/pre-step")!({
        agent: { session }, turn, modelSelection: { provider, model },
      }, () => result), result);
      event("assistant/attempt", { turn });
    };
    const end = (turn: number, kind = "error", error = timeout) => event("turn/end", { turn, reason: { kind, error } });
    return { attempt, end, event, fail(turn: number, provider?: string) { attempt(turn, provider); end(turn); } };
  }
  return { session, notices };
}

test("only two final timeouts on one Loop route in one session trigger a single hint", () => {
  const { session, notices } = fixture();
  const a = session("a"), b = session("b");
  a.attempt(1);
  a.fail(1);
  b.fail(1);
  b.fail(2, "loop-model-b");
  assert.deepEqual(notices, []);
  const gateway = { code: "UNKNOWN", status: 504, message: "gateway" };
  a.attempt(2);
  a.end(2, "error", gateway);
  a.fail(3);
  assert.deepEqual(notices, ["a"]);
  a.end(4, "completed");
  a.fail(5);
  a.fail(6);
  assert.deepEqual(notices, ["a", "a"]);
});

test("session routes distinguish model ids even when the retry middleware consumes the error", () => {
  const { session, notices } = fixture();
  const a = session("a"), route = `loop-${"a".repeat(24)}`;
  a.fail(1, route);
  a.attempt(2, route, "b");
  a.end(2, "error", { code: "UNKNOWN", message: "HTTP 504" });
  assert.deepEqual(notices, []);
  a.attempt(3, route, "b");
  a.end(3, "error", { code: "UND_ERR_HEADERS_TIMEOUT", message: "" });
  assert.deepEqual(notices, ["a"]);
});

test("cancellation, other failures, missing model attempts and other providers break a streak", () => {
  const { session, notices } = fixture();
  const a = session("a");
  a.fail(1);
  a.attempt(2);
  a.end(2, "aborted");
  a.fail(3);
  a.end(4);
  a.fail(5);
  a.attempt(6);
  a.end(6, "error", { code: "AUTH", message: "unauthorized" });
  a.fail(7);
  a.fail(8, "other");
  a.fail(9, "other");
  a.fail(10);
  a.event("assistant/message");
  a.fail(11);
  assert.deepEqual(notices, []);
});
