/**
 * Transport for Loop-managed model requests.
 *
 * Node's built-in fetch (undici) aborts a request whose response headers have
 * not arrived within five minutes (`headersTimeout`), and a streaming body
 * without progress for five minutes (`bodyTimeout`). Loop's gateway can wait
 * well past that for a reasoning model's first token, which is why Loop model
 * routes use an explicit stream idle watchdog. DSH's pi-ai adapter passes
 * no custom undici dispatcher, so requests to the local Loop daemon would
 * otherwise die at five minutes with UND_ERR_HEADERS_TIMEOUT.
 *
 * This module wraps `fetch` only for the Loop daemon's model routes and sends
 * those requests through `node:http`/`node:https`, which apply no built-in
 * response-header timeout. The caller's own AbortSignal (DSH's stream idle
 * watchdog) still cancels the request and stream.
 *
 * @module loop-dsh/loop-model-fetch
 */
import { createTimingLog } from "./model-timing-log.js";
import http from "node:http";
import https from "node:https";
import { Readable } from "node:stream";

type FetchInput = Parameters<typeof fetch>[0];
type FetchInit = Parameters<typeof fetch>[1];
export type FetchLike = (input: FetchInput, init?: FetchInit) => Promise<Response>;

/** Current and legacy Loop daemon model proxy routes (see specs/architecture/daemon-runtime-protocol.md). */
const LOOP_MODEL_ROUTE = /^\/api\/(?:local\/v1|internal)\/runtimes\/[^/]+\/models\/v1(?:\/|$)/;
const INSTALL_KEY = Symbol.for("loop-dsh.loop-model-fetch");

interface FetchInstallState {
  count: number;
  base: FetchLike;
  wrapper: FetchLike;
}

function toUrl(input: FetchInput): URL | undefined {
  if (typeof input === "string") {
    try { return new URL(input); } catch { return undefined; }
  }
  if (input instanceof URL) return input;
  const candidate = input as { url?: unknown } | null;
  if (candidate !== null && typeof candidate?.url === "string") {
    try { return new URL(candidate.url); } catch { return undefined; }
  }
  return undefined;
}

function isLoopbackHost(hostname: string): boolean {
  return hostname === "127.0.0.1" || hostname === "localhost" || hostname === "::1" || hostname === "[::1]";
}

/** Whether a request targets the local Loop daemon's model proxy route. */
export function isLoopModelRequest(input: FetchInput): boolean {
  const url = toUrl(input);
  return url !== undefined && isLoopbackHost(url.hostname) && LOOP_MODEL_ROUTE.test(url.pathname);
}

function requestHeaders(init: FetchInit): Record<string, string> {
  const headers: Record<string, string> = {};
  if (!init?.headers) return headers;
  new Headers(init.headers as HeadersInit).forEach((value, name) => {
    headers[name] = value;
  });
  return headers;
}

function encodeBody(body: unknown): string | Uint8Array | undefined {
  if (body === undefined || body === null) return undefined;
  if (typeof body === "string") return body;
  if (body instanceof URLSearchParams) return body.toString();
  if (body instanceof ArrayBuffer) return new Uint8Array(body);
  if (ArrayBuffer.isView(body)) return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
  throw new TypeError("Loop model fetch does not support streamed request bodies");
}

function responseHeaders(raw: http.IncomingHttpHeaders): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(raw)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const item of value) headers.append(name, item);
    } else {
      headers.append(name, value);
    }
  }
  return headers;
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason !== undefined ? signal.reason : new DOMException("This operation was aborted", "AbortError");
}

function transportError(error: unknown, signal: AbortSignal | null | undefined): unknown {
  if (signal?.aborted) return abortReason(signal);
  return new TypeError("fetch failed", { cause: error });
}

export interface LoopModelTiming {
  requestBytes: number;
  toolCount: number | null;
  status: number | null;
  headersMs: number | null;
  firstChunkMs: number | null;
  maxGapMs: number;
  totalMs: number;
  outcome: "completed" | "failed" | "cancelled";
  stage: "headers" | "first_chunk" | "stream" | "end";
}

function countTools(body: string | Uint8Array | undefined, bytes: number): number | null {
  if (!body) return 0;
  // Never parse beyond the daemon's model request limit or retain the parsed payload.
  if (bytes > 8 * 1024 * 1024) return null;
  try {
    const tools = JSON.parse(typeof body === "string" ? body : new TextDecoder().decode(body))?.tools;
    return Array.isArray(tools) ? tools.length : 0;
  } catch {
    return null;
  }
}

type TimingSink = (sample: LoopModelTiming) => void;

function requestTiming(body: string | Uint8Array | undefined, report: TimingSink) {
  const requestBytes = body === undefined ? 0 : Buffer.byteLength(body);
  const toolCount = countTools(body, requestBytes);
  const start = performance.now();
  const elapsed = () => Math.round(performance.now() - start);
  let status: number | null = null;
  let headersMs: number | null = null;
  let firstChunkMs: number | null = null;
  let lastChunkMs: number | null = null;
  let maxGapMs = 0;
  let finished = false;
  return {
    requestBytes,
    headers(code: number) {
      status = code;
      headersMs = elapsed();
    },
    chunk() {
      const now = elapsed();
      firstChunkMs ??= now;
      if (lastChunkMs !== null) maxGapMs = Math.max(maxGapMs, now - lastChunkMs);
      lastChunkMs = now;
    },
    finish(outcome: LoopModelTiming["outcome"]) {
      if (finished) return;
      finished = true;
      const totalMs = elapsed();
      // Include a final stall that ended without another chunk (e.g. idle timeout).
      if (lastChunkMs !== null) maxGapMs = Math.max(maxGapMs, totalMs - lastChunkMs);
      const stage = outcome === "completed" ? "end" : status === null ? "headers"
        : firstChunkMs === null ? "first_chunk" : "stream";
      try {
        report({ requestBytes, toolCount, status, headersMs, firstChunkMs, maxGapMs, totalMs, outcome, stage });
      } catch {
        // Diagnostics must not interrupt transport or replace the caller's error.
      }
    },
  };
}

function observedStream(incoming: http.IncomingMessage, timing: ReturnType<typeof requestTiming>) {
  const reader = Readable.toWeb(incoming).getReader();
  // Observe after toWeb owns flow control. Gaps can include downstream backpressure.
  incoming.on("data", timing.chunk);
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const result = await reader.read();
      if (result.done) controller.close();
      else controller.enqueue(result.value);
    },
    cancel(reason) {
      timing.finish("cancelled");
      return reader.cancel(reason);
    },
  }, { highWaterMark: 0 });
}

function loopModelRequest(input: FetchInput, init: FetchInit, report: TimingSink): Promise<Response> {
  const url = toUrl(input);
  if (url === undefined) throw new TypeError("Invalid Loop model request URL");
  const method = (init?.method ?? "GET").toUpperCase();
  const headers = requestHeaders(init);
  const body = encodeBody(init?.body);
  const timing = requestTiming(body, report);
  if (body !== undefined && headers["content-length"] === undefined && headers["transfer-encoding"] === undefined) {
    headers["content-length"] = String(timing.requestBytes);
  }
  const signal = init?.signal ?? undefined;

  const transport = url.protocol === "https:" ? https : http;
  return new Promise<Response>((resolve, reject) => {
    if (signal?.aborted) throw abortReason(signal);
    let response: http.IncomingMessage | undefined;
    let settled = false;
    let abortListenerAttached = false;

    function removeAbort(): void {
      if (signal && abortListenerAttached) {
        signal.removeEventListener("abort", onAbort);
        abortListenerAttached = false;
      }
    }
    function fail(error: unknown): void {
      if (settled) return;
      settled = true;
      removeAbort();
      reject(error);
    }
    function onAbort(): void {
      timing.finish("cancelled");
      const error = abortReason(signal!);
      response?.destroy(error as Error);
      request.destroy(error as Error);
      fail(error);
    }

    const request = transport.request(url, { method, headers }, (incoming) => {
      if (settled) {
        incoming.destroy();
        return;
      }
      settled = true;
      response = incoming;
      const status = incoming.statusCode ?? 500;
      timing.headers(status);
      const finish = (outcome: LoopModelTiming["outcome"]) => {
        removeAbort();
        timing.finish(outcome);
      };
      incoming.once("end", () => finish("completed"));
      incoming.once("close", () => finish("failed"));
      incoming.once("error", () => finish("failed"));
      const bodyless = method === "HEAD" || status === 204 || status === 205 || status === 304;
      if (bodyless) incoming.resume();
      const stream = bodyless ? null : observedStream(incoming, timing);
      resolve(new Response(stream as BodyInit | null, {
        status,
        statusText: incoming.statusMessage ?? "",
        headers: responseHeaders(incoming.headers),
      }));
    });
    request.once("error", (error) => {
      if (settled) {
        response?.destroy(error);
        return;
      }
      fail(transportError(error, signal));
    });
    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
      abortListenerAttached = true;
    }
    if (body !== undefined) request.end(body);
    else request.end();
  }).catch((error: unknown) => {
    timing.finish(signal?.aborted ? "cancelled" : "failed");
    throw error;
  });
}

/** Wrap `baseFetch` so Loop model routes use the daemon transport, everything else stays untouched. */
export function createLoopModelFetch(
  baseFetch: FetchLike,
  report: TimingSink = (sample) => console.info("[loop-dsh] model timing", JSON.stringify(sample)),
): FetchLike {
  return async (input, init) => {
    if (!isLoopModelRequest(input)) return baseFetch(input, init);
    return loopModelRequest(input, init, report);
  };
}

function installState(): FetchInstallState | undefined {
  return (globalThis as unknown as { [key: symbol]: FetchInstallState | undefined })[INSTALL_KEY];
}

function setInstallState(state: FetchInstallState | undefined): void {
  (globalThis as unknown as { [key: symbol]: FetchInstallState | undefined })[INSTALL_KEY] = state;
}

/**
 * Install the Loop model transport wrapper on the global fetch used by DSH's
 * OpenAI/pi-ai clients. Reference-counted so plugin reloads cannot stack
 * wrappers or restore over another plugin's fetch. Returns an idempotent
 * disposer that restores the previous fetch once the last user releases it.
 */
export function installLoopModelFetch(): () => void {
  let state = installState();
  if (state === undefined) {
    const base = globalThis.fetch;
    if (typeof base !== "function") return () => {};
    const persist = createTimingLog();
    const wrapper = createLoopModelFetch(base as FetchLike, (sample) => {
      void persist(sample);
      console.info("[loop-dsh] model timing", JSON.stringify(sample));
    });
    state = { count: 0, base: base as FetchLike, wrapper };
    setInstallState(state);
    (globalThis as { fetch: FetchLike }).fetch = wrapper;
  }
  state.count += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    state.count -= 1;
    if (state.count > 0) return;
    if (globalThis.fetch === state.wrapper) {
      (globalThis as { fetch: FetchLike }).fetch = state.base;
      setInstallState(undefined);
    }
  };
}
