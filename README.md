# Loop for DeepSeek Harness (`@pingkai/loop-dsh`)

`@pingkai/loop-dsh` integrates DeepSeek Harness (DSH) natively into Loop's unified **Machine + `loop daemon` + Attached `deepseek-harness` Runtime + Standard `Agent`** architecture.

## Requirements

- **DeepSeek Harness (DSH)**: **`0.2.2-rc.5` or newer** (`engines.dsh: ">=0.2.2-rc.5"`). Compatible out of the box with both the public Desktop / npm `latest` release (**`0.2.2-rc.5`**) and **`0.2.3-alpha.3`+**:
  - On DSH `>=0.2.3-alpha.3`, Loop models register via `ctx.piAiProviders` and Loop MCP tools use `toolLoading: "on-demand"`.
  - On DSH `0.2.2-rc.5` (and `0.2.3-alpha.1..2`), the plugin automatically falls back to an isolated `@deepseek-ai/dsh-llm-pi-ai` adapter over `ctx.llm` and standard eager MCP tool loading with full feature parity.
- **Node.js**: **`>=24.9.0`** (covers DSH `0.2.2-rc.5`'s bundled Node `24.21.0` runtime as well as Node `24.22+` and `26+`).
- **Loop Server**: Loop `main` with `/api/local/v1` daemon support and external OAuth/embedded-page fixes, incoming direct channel `@mention` mapping and machine binding deduplication.

## End-to-End Flow

1. **Install Plugin**: Download `loop-dsh.tgz` from the latest release. It supports macOS, Linux and Windows on x64 and ARM64.
   In DSH Desktop, open **Plugins → Add plugin**, enter the absolute path to the downloaded `.tgz` archive, then install and enable it. Desktop manages its own profile. Web/headless users can run `dsh plugin --profile <profile-name> add /absolute/loop-dsh.tgz`. Pure JavaScript/TypeScript package with zero native C/C++ addons.
   After upgrading an existing plugin, fully quit and reopen DSH so the host reloads the new package entry point. Confirm the installed version and running status on the Plugins page.
2. **Configure & Sign In via OAuth 2.1 + PKCE**: Open **Settings → Loop**, choose the server and sign in. CLI users can run `loop-dsh login --server-url https://loop.example.com --dsh-home /absolute/dsh-home` against the same host home.
3. **Provision / Reuse Headless `loop daemon`**:
   - The plugin verifies its bundled platform archive and starts one headless daemon in its private profile. It reuses a running instance only when the receipt identifies the same packaged daemon.
   - The private profile defaults to `<stateDir>/daemon`. An explicit data root uses `<root>/dsh-daemon`. The verified executable lives at `bin/<archive-sha256>/loop` (`loop.exe` on Windows).
   - When updating from v2.1.4 or earlier, sign in once in Settings → Loop to register the private Machine. The previous profile retains its own credentials.
4. **Join Workspace Machine & Provision Standard Agent**:
   - Exchanges `/api/v1/auth/oauth/bootstrap` to provision or reuse your workspace `Machine` (`connectToken`) and standard `deepseek-harness` `Agent` (including native `isSuperAgent` support), then runs `loop connect`.
5. **Attach `deepseek-harness` Runtime & Bidirectional Session Sync**:
   - Attaches over pure HTTP/SSE to `http://127.0.0.1:<port>/api/local/v1/runtimes/deepseek-harness/attachments` using `X-Loop-Control-Token` so Loop dispatches agent turns directly into live DSH sessions with `LOOP_EXEC_*` and Loop MCP injected;
   - Admits host-created root sessions through the native daemon before first-turn tool capture, preserving their chosen model and cwd. Subagents inherit scoped parent tools; business permissions and actor attribution stay Loop-owned.
   - Syncs local DSH user/assistant turns to `/api/local/v1/runtimes/deepseek-harness/local-turns` with Origin Fencing (preventing self-echo wakes while still waking `@`-mentioned teammates), maps incoming Loop channels (direct `@mention`), threads, and DMs into matching DSH workspaces via `host.conversation.resolve`, and provides per-session `synced` / `local_only` mode controls. Host-created sessions default to `local_only`: connecting for Loop-hosted models does not upload local conversations unless a session is explicitly switched to `synced`.

## CLI Usage

```bash
# Configure Loop server URL and optional binary override
npx loop-dsh configure --server-url https://loop.example.com --dsh-home /absolute/dsh-home

# Authenticate via OAuth PKCE, bootstrap Machine + Agent, and start/connect loop daemon
npx loop-dsh login --server-url https://loop.example.com --dsh-home /absolute/dsh-home

# Inspect current plugin, daemon, and runtime attachment status
npx loop-dsh status --dsh-home /absolute/dsh-home

# Toggle local-only privacy mode for a specific DSH session
npx loop-dsh sync-mode --session session-1234 --mode local_only --dsh-home /absolute/dsh-home

# Self-upgrade headless loop daemon binary
npx loop-dsh upgrade --dsh-home /absolute/dsh-home
```

## Development & Verification

```bash
npm run bootstrap
npm run check
npm test
```

When `/tmp/loop-headless` (or `LOOP_HEADLESS_BIN`) is present, `npm test` also exercises a real daemon with simulated OAuth/server/host components. It covers binary provisioning, startup, HTTP/SSE attachment and binding/sync mechanics; it is not a real DSH/model end-to-end result. Separate executable runners verify real daemon protocol, real-model business effects, Web and Desktop journeys; see [the acceptance matrix](docs/testing/daemon-runtime-acceptance.md).

## Architecture & Specifications

- [`docs/external-integration-api.html`](./docs/external-integration-api.html) — **Loop 外部接入 API 文档**（面向外部开发者：左侧导航、离线自带内联 SVG 架构与时序图、`/api/local/v1/*` 全量参数级接口参考、curl/Python/Node.js 快速接入示例）。
- [`SPECS.md`](./SPECS.md) — canonical architecture, daemon bridge protocol, and product specifications.
- [`docs/architecture.md`](./docs/architecture.md) — system topology, source module map, and local state layout.
- [`docs/super-agent-api.html`](./docs/super-agent-api.html) — offline Chinese Super Agent guide, complete Exec/MCP schemas and Loop DSH code examples.
- [`AGENTS.md`](./AGENTS.md) — contributor and coding-agent working rules and anti-regression guardrails.

## License

Apache License 2.0 — see [LICENSE](LICENSE).
