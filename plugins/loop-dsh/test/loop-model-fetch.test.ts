import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";

import { createLoopModelFetch, installLoopModelFetch, isLoopModelRequest } from "../src/loop-model-fetch.js";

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
