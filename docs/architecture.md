# Developer Architecture & Code Map (`@pingkai/loop-dsh`)

> Implementation map for contributors and coding agents. Normative product and protocol rules live in [`SPECS.md`](../SPECS.md).

## 1. System Topology

```text
+-------------------------------------------------------------------+
| Host Computer                                                     |
|                                                                   |
|  +-----------------------------+    X-Loop-Control-Token (WS/HTTP)|
|  | DeepSeek Harness +          | <==============================> |
|  | @pingkai/loop-dsh (Pure JS) |   127.0.0.1:<port>/api/internal/ |
|  +-----------------------------+   runtimes/deepseek-harness/*    |
|        |                                         ^                |
|        | 1. OAuth PKCE (/api/v1/auth/oauth/*)    |                |
|        | 2. loop connect                         v                |
|        |                           +---------------------------+  |
|        |                           | loop daemon               |  |
|        |                           | (plugin-owned daemon)    |  |
|        |                           +---------------------------+  |
+--------|-----------------------------------------|----------------+
         | HTTPS (bootstrap only)                  | WSS + HTTPS (runtime)
         v                                         v
+-------------------------------------------------------------------+
| Loop Server                                                       |
| - OAuth 2.1 PKCE + Machine/Agent Bootstrap (/api/v1/auth/oauth/*) |
| - Standard Machine + Agent (runtime="deepseek-harness")           |
| - Canonical scope_messages + OriginAgentFenceID echo fencing      |
+-------------------------------------------------------------------+
```

## 2. Package & Source Layout

Repository workspace root delegates build/typecheck/test scripts to `plugins/loop-dsh/`:

| File | Responsibility |
| --- | --- |
| `plugins/loop-dsh/src/index.ts` | Cordis plugin entry (`apply`), registers `ctx.loopDsh` (`LoopDshService`) and manages plugin disposal. |
| `plugins/loop-dsh/src/service.ts` | High-level coordinator combining `ConfigStore`, `DaemonManager`, `RuntimeBridge`, `LocalTurnSyncClient`, and `loginAndBootstrap`. |
| `plugins/loop-dsh/src/resource-links.ts` | Shared canonical Loop resource URLs for readable composer references and sidebar navigation. |
| `plugins/loop-dsh/src/catalog.ts` | Paginated Agent/knowledge discovery through the daemon for public DSH input triggers, with server/workspace/Agent identity fences. |
| `plugins/loop-dsh/src/model-catalog.ts` | Metadata-only DSH model picker registration, with per-call native Session credentials. Upstream keys and business authorization remain in Loop/Daemon. |
| `plugins/loop-dsh/src/workspace-routing.ts` | Public DSH workspace and Session placement: default conversations, first name matching, and stable ID reuse. Business permissions stay in Loop. |
| `plugins/loop-dsh/src/capability-guide.ts` | Optional capability-level guidance returned by `loop_guide`; full manuals are not part of every Session's default prompt. |
| `plugins/loop-dsh/src/config.ts` | Private, atomic schema v3 storage of connection state, OAuth, binding and session sync settings. |
| `plugins/loop-dsh/src/oauth-bootstrap.ts` | OAuth 2.1 public client registration, loopback callback listener, S256 PKCE code exchange, token refresh/revoke, and `/api/v1/auth/oauth/bootstrap` provisioning. |
| `plugins/loop-dsh/src/daemon-manager.ts` | Validates receipt ownership, verifies the packaged archive and starts the private daemon. |
| `plugins/loop-dsh/src/runtime-bridge.ts` | Reconnecting WebSocket JSON-RPC 2.0 client for `/api/internal/runtimes/deepseek-harness/attach` and Cordis host session adapter (`LOOP_RUNTIME_SOURCE_KIND = "loop-runtime"`). |
| `plugins/loop-dsh/src/host-runtime-services.ts` | Session-scoped system instructions, model binding, Loop MCP, and `loop_exec({argv:[group,action],input:{...}})`; the bridge serializes optional input once and installs credentials only in the child environment, never global `process.env`. |
| `plugins/loop-dsh/src/local-session-admission.ts` | Uses the public host maintenance gate to admit tools before waking input reaches model/tool capture; retains authority while a root or descendant is active, releases it at idle/disposal, and reconciles active sessions after reconnect. |
| `plugins/loop-dsh/src/local-turn-sync.ts` | Bridges local DSH session turns to `/api/internal/runtimes/deepseek-harness/{bindings,local-turns}` while honoring `local_only` privacy mode and `loop-runtime` echo suppression. Before daemon acceptance, transient failures retain ordered in-memory requests with stable IDs; acceptance hands durability to the existing daemon queue. |
| `plugins/loop-dsh/src/cli.ts` | Standalone `loop-dsh` CLI (`status`, `configure`, `login`, `connect`, `sync-mode`, `upgrade`, `disconnect`). |
| `plugins/loop-dsh/src/client.ts` / `connection-ui.ts` | DSH Settings → Loop and its owner-authenticated DSH connection RPC. Browser UI never receives the daemon control token. |
| Resource reference navigation in `client.ts` / `service.ts` | Public Sidebar resource handler opens `/mentions/...` using the original session's native server/workspace metadata (or a canonical full link's original destination). DSH embeds references and business pages. The explicit OAuth sign-in action uses the system browser; Loop owns resource parsing, readers and authorization. No OAuth/Agent/daemon credential is forwarded to the frame. |
| `skills/loop-dsh/SKILL.md` | Agent skill teaching attached DSH sessions how to use `loop exec` and Loop MCP tools. |

## 3. Local File Locations

- `<privateDaemonDir>/run/daemon.json`: canonical `loop daemon` receipt (`baseUrl`, `controlToken`, `instanceId`, `pid`).
- The private profile defaults to `<stateDir>/daemon`. An explicit data root uses `<root>/dsh-daemon`. The verified executable lives at `bin/<archive-sha256>/loop` (`loop.exe` on Windows).
- `<privateDaemonDir>/servers.yaml`: `Machine` credentials owned exclusively by `loop daemon`.
- `<dshHome>/loop-dsh/config-v3.json` (default `~/.dsh/loop-dsh/config-v3.json`, overridable with `LOOP_DSH_STATE_DIR` or `--state-dir`): plugin configuration, OAuth refresh metadata, active `(workspaceId, machineId, agentId)` binding, and per-session `sessionSyncModes`. CLI `--dsh-home` must identify the running DSH host's home.

## 4. Development & End-to-End Verification

```bash
# Install dependencies, typecheck, and run unit + mock bridge tests
npm run bootstrap
npm run check
npm test

# Run real-daemon integration against a compiled headless loop binary.
# The fixture uses a simulated OAuth server and does not prove real DSH/model execution.
LOOP_HEADLESS_BIN=/tmp/loop-headless npm test
```

The CLI configures and connects the daemon; only a live DSH host with a real session adapter attaches the runtime. Prompt RPC acknowledgement follows durable inbox persistence, while model execution continues asynchronously. Verify completion through streamed terminal events and canonical Loop message/task readback.

Host-created local sessions use daemon `sessions/attach` with their exact ID and original cwd. Admission, local sync, and the Settings session selector share classification of the daemon's persistent bindings plus live context, so a plugin restart does not reinterpret a native Worker session or another Agent's session as the selected local SuperAgent. The resulting `hostSessionOnly` stream installs scoped native tools while preserving the DSH model and local turn ownership. Because request headers are prepared synchronously, a step that selects a Loop-managed model (`loop-model-*`) performs its admission at the `agent/pre-step` waterfall — after tool capture and before the first request — and resolves only once the streamed `session/open` installed the session credential; switching models in an existing session therefore needs no manual reconnect. Auxiliary model calls that select a Loop-managed route (such as session-title generation) admit the owning session at the `llm/stream` waterfall before request headers are prepared. Subagents inherit the parent's existing authority rather than creating a separate Agent identity. Runtime protocol and release semantics are defined in [daemon-runtime-protocol](../specs/architecture/daemon-runtime-protocol.md).

Loop-managed model requests to the local daemon model proxy routes (`/api/local/v1/runtimes/:runtime/models/v1/*`, legacy `/api/internal/runtimes/deepseek-harness/models/v1/*`) use a dedicated `node:http`/`node:https` fetch wrapper installed by the plugin to avoid undici's default deadlines. The caller's AbortSignal still cancels requests. `streamIdleTimeoutMs` is 5 minutes per outstanding stream read, not a whole-step deadline. The SDK header timeout is 10 minutes. Both routes allow one retry for empty responses, invalid tool arguments, rate limits, server and transport failures, but none for `TIMEOUT`. The installed adapter classifies explicit HTTP 504 as `SERVER`, so it can still retry once.

After two consecutive turns ending in a timeout on the same Loop route and model, the plugin emits one local session error suggesting a manual model change. Retry attempts within a turn do not count as separate turns. The plugin never changes the model or resends the turn.

`[loop-dsh] model timing` records only request bytes, tool count (unknown for malformed or oversized payloads), HTTP status, elapsed milliseconds to headers and first body chunk, maximum inter-chunk gap including the final stall, total time, transport outcome and stage. Gaps can include backpressure. A completed transfer can still be an HTTP error. The first chunk need not contain visible text.

With a Loop model selected and more than ten visible tools, `/loop-model-probe run` starts up to 30 potentially billable auxiliary requests. It rotates groups of zero, ten and all visible tool definitions, ten samples each, with a fixed short prompt, no history and no tool execution. The 90-second sample deadline is deliberately shorter than normal chat timeouts. `/loop-model-probe status` shows successes, attempts, timeouts and median first visible text latency for successful samples; `/loop-model-probe stop` cancels. Only the initiating session can access the latest in-memory report. A change in model or tools stops the comparison before the next sample; rerun after the session stabilizes. The probe measures short-prompt behavior, not long-history performance.

Universal release packages (`loop-dsh.tgz`) include two zstd frames (x64 and arm64) for six executables selected by an explicit SHA-256 manifest. Local builds can use `--target <platform>-<arch>` to create a single-platform package with matching `os`/`cpu` guards. Startup prefers a live daemon, then an explicit binary, the managed configuration-directory binary, and the bundled artifact before source-only fallbacks. `--platform-package` remains supported for 1-artifact manifests; a single-platform build covers only its declared platform and is not proof of all-platform compatibility. See [product setup](../specs/product/README.md) and [build-release.mjs](../plugins/loop-dsh/scripts/build-release.mjs).

Use the [Super Agent API guide](./super-agent-api.html) for installation, exact CLI/MCP usage, wire contracts, and the DSH code walkthrough. The [acceptance method](./testing/daemon-runtime-acceptance.md) and [scenario catalog](./testing/daemon-runtime-cases.json) separate real-daemon checks, real DSH/model journeys, and Web/Desktop acceptance; none substitutes for another.

### Universal daemon packaging

Schema 1 maps a platform and architecture to a standalone tar archive. Schema 2 maps the same six targets to two zstd frames, one per architecture. Each frame contains the Linux, Darwin and Windows executables consecutively. Each manifest entry records the frame name and SHA-256 plus a member offset, byte length, executable SHA-256 and original platform archive SHA-256. Offsets are contiguous in the stated order.

The host verifies the compressed frame before decoding it. It streams through the selected executable, verifies its exact length and digest, then installs it atomically. The synchronous installer API remains available. The original platform archive SHA-256 identifies the installation path and daemon owner in both formats. Switching packages with the same daemon therefore reuses the running process. A change to the compressed group alone does not trigger a daemon upgrade.
