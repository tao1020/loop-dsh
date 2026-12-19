import assert from "node:assert/strict";
import http, { createServer } from "node:http";
import { PassThrough } from "node:stream";
import type { AddressInfo } from "node:net";
import test from "node:test";

import { createLoopModelFetch, installLoopModelFetch, isLoopModelRequest } from "../src/loop-model-fetch.js";
import type { LoopModelTiming } from "../src/loop-model-fetch.js";

function modelUrl(server: ReturnType<typeof createServer>, path = "/api/local/v1/runtimes/deepseek-harness/models/v1/chat/completions"): string {
  const address = server.address() as AddressInfo;
  return `http://127.0.0.1:${address.port}${path}`;
}

async function listen(server: ReturnType<typeof createServer>): Promise<void> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
}

test("isLoopModelRequest matches only local Loop daemon model proxy routes", () => {
  assert.equal(isLoopModelRequest("http://127.0.0.1:12345/api/local/v1/runtimes/deepseek-harness/models/v1/chat/completions"), true);
  assert.equal(isLoopModelRequest(new URL("http://localhost:12345/api/internal/runtimes/deepseek-harness/models/v1/messages")), true);
  assert.equal(isLoopModelRequest("http://127.0.0.1:12345/api/local/v1/runtimes/deepseek-harness/catalog?kind=models"), false);
  assert.equal(isLoopModelRequest("http://127.0.0.1:12345/v1/chat/completions"), false);
  assert.equal(isLoopModelRequest("https://loop.example/api/local/v1/runtimes/x/models/v1/chat/completions"), false);
});

test("createLoopModelFetch delegates non-Loop requests to the base fetch", async () => {
  const calls: string[] = [];
  const base = (async (input: Parameters<typeof fetch>[0]) => {
    calls.push(String(input));
    return new Response("base", { status: 201 });
  }) as typeof fetch;
  const fetchLoop = createLoopModelFetch(base);
  const response = await fetchLoop("http://127.0.0.1:1/v1/chat/completions");
  assert.equal(response.status, 201);
  assert.equal(await response.text(), "base");
  assert.deepEqual(calls, ["http://127.0.0.1:1/v1/chat/completions"]);
});

test("Loop model fetch waits for delayed headers and streams the body", async () => {
  let received: { method?: string; url?: string; headers: Record<string, unknown>; body: string } | undefined;
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    req.on("end", () => {
      received = { method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString() };
      setTimeout(() => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write("data: first\n\n");
        setTimeout(() => res.end("data: [DONE]\n\n"), 30);
      }, 120);
    });
  });
  await listen(server);
  try {
    const fetchLoop = createLoopModelFetch((async () => {
      throw new Error("base fetch must not run for a Loop model route");
    }) as typeof fetch);
    const body = JSON.stringify({ model: "loop/deepseek-v4-flash", stream: true });
    const response = await fetchLoop(modelUrl(server), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer token" },
      body,
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "text/event-stream");
    assert.equal(received?.method, "POST");
    assert.equal(received?.url, "/api/local/v1/runtimes/deepseek-harness/models/v1/chat/completions");
    assert.equal(received?.headers["content-type"], "application/json");
    assert.equal(received?.headers.authorization, "Bearer token");
    assert.equal(received?.headers["content-length"], String(Buffer.byteLength(body)));
    assert.deepEqual(JSON.parse(received!.body), { model: "loop/deepseek-v4-flash", stream: true });
    assert.equal(await response.text(), "data: first\n\ndata: [DONE]\n\n");
  } finally {
    server.close();
  }
});

test("Loop model fetch honors AbortSignal while waiting for headers and during the body", async () => {
  const closed = new Set<string>();
  const server = createServer((req, res) => {
    const key = req.url ?? "";
    req.once("close", () => closed.add(key));
    if (key.endsWith("?body=1")) {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("data: first\n\n");
      return;
    }
    // Never send headers: the caller's abort must destroy the waiting request.
  });
  await listen(server);
  try {
    const fetchLoop = createLoopModelFetch((async () => {
      throw new Error("base fetch must not run");
    }) as typeof fetch);

    const headerReason = new Error("stream idle timeout during headers");
    const headerController = new AbortController();
    const headerPath = "/api/local/v1/runtimes/deepseek-harness/models/v1/chat/completions?headers=1";
    const pendingHeaders = fetchLoop(modelUrl(server, headerPath), {
      method: "POST",
      body: "{}",
      signal: headerController.signal,
    });
    setTimeout(() => headerController.abort(headerReason), 20);
    await assert.rejects(pendingHeaders, (error) => error === headerReason);

    const bodyReason = new Error("stream idle timeout during body");
    const bodyController = new AbortController();
    const bodyPath = "/api/local/v1/runtimes/deepseek-harness/models/v1/chat/completions?body=1";
    const response = await fetchLoop(modelUrl(server, bodyPath), {
      method: "POST",
      body: "{}",
      signal: bodyController.signal,
    });
    assert.equal(response.status, 200);
    const reader = response.body!.getReader();
    assert.equal(new TextDecoder().decode((await reader.read()).value), "data: first\n\n");
    bodyController.abort(bodyReason);
    await assert.rejects(async () => {
      while (!(await reader.read()).done) await new Promise((resolve) => setTimeout(resolve, 1));
    }, (error) => error === bodyReason);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(closed.has(headerPath), true);
    assert.equal(closed.has(bodyPath), true);
  } finally {
    server.closeAllConnections?.();
    server.close();
  }
});

test("model timing observes bounded streams without exposing payloads or identifiers", async (t) => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const incoming = Object.assign(new PassThrough({ highWaterMark: 4 }), {
    statusCode: 503, headers: { "x-id": "private-header" },
  });
  t.mock.method(http, "request", (_url: URL, _options: unknown, respond: (res: typeof incoming) => void) => {
    now = 10;
    respond(incoming);
    return new PassThrough();
  });
  const samples: LoopModelTiming[] = [];
  const fetchLoop = createLoopModelFetch(fetch, (sample) => samples.push(sample));
  const body = JSON.stringify({ tools: [{ name: "private-tool" }], input: "秘密" });
  const response = await fetchLoop("http://localhost/api/local/v1/runtimes/private/models/v1", {
    body, method: "POST", headers: { authorization: "private-auth" },
  });
  now = 30;
  incoming.write("private-response");
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(incoming.isPaused(), true);
  assert.equal(samples.length, 0);
  now = 80;
  incoming.end("!");
  assert.equal(await response.text(), "private-response!");
  assert.deepEqual(samples, [{ requestBytes: Buffer.byteLength(body), toolCount: 1, status: 503,
    headersMs: 10, firstChunkMs: 30, maxGapMs: 50, totalMs: 80, outcome: "completed", stage: "end" }]);
});

test("model timing distinguishes abort, reader cancellation and transport failure exactly once", async (t) => {
  const samples: LoopModelTiming[] = [];
  const fetchLoop = createLoopModelFetch(fetch, (sample) => samples.push(sample));
  const url = "http://localhost/api/local/v1/runtimes/private/models/v1";
  const error = new Error("private-reason");
  await assert.rejects(fetchLoop(url, { signal: AbortSignal.abort(error) }), (e) => e === error);
  let incoming: PassThrough;
  t.mock.method(http, "request", (_url: URL, _options: unknown, respond: (res: PassThrough) => void) => {
    incoming = Object.assign(new PassThrough(), { statusCode: 200, headers: {} });
    respond(incoming);
    return new PassThrough();
  });
  const cancelled = await fetchLoop(url);
  await cancelled.body!.cancel(error);
  assert.equal(incoming!.destroyed, true);
  const reader = (await fetchLoop(url)).body!.getReader();
  incoming!.write("private");
  await reader.read();
  incoming!.destroy(error);
  await assert.rejects(reader.read(), (e) => e === error);
  assert.deepEqual(samples.map(({ outcome, stage }) => [outcome, stage]), [
    ["cancelled", "headers"], ["cancelled", "first_chunk"], ["failed", "stream"],
  ]);
  assert.doesNotMatch(JSON.stringify(samples), /private/);
});

test("installLoopModelFetch reference-counts the global fetch wrapper", () => {
  const original = globalThis.fetch;
  const releaseOuter = installLoopModelFetch();
  try {
    const wrapper = globalThis.fetch;
    assert.notEqual(wrapper, original);
    const releaseInner = installLoopModelFetch();
    assert.equal(globalThis.fetch, wrapper);
    releaseInner();
    assert.equal(globalThis.fetch, wrapper);
    releaseOuter();
    assert.equal(globalThis.fetch, original);
  } finally {
    releaseOuter();
  }
});
