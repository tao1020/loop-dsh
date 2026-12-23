# Loop for DeepSeek Harness (`@pingkai/loop-dsh`)

[中文](README.md) · [English](README.en.md)

> Bring Loop into DeepSeek Harness: search team knowledge, use Loop models and Skills, assign tasks, track progress, and run workflows, all in one conversation.

`@pingkai/loop-dsh` integrates DeepSeek Harness (DSH) natively into Loop's unified **Machine + `loop daemon` + Attached `deepseek-harness` Runtime + Standard `Agent`** architecture. Once installed and signed in, every DSH session gains Loop's workspace, Agent, models, Skills, knowledge base, and MCP tools, with bidirectional session and task-state sync.

## ✨ Features

- 🔐 **OAuth 2.1 + PKCE bootstrap**: securely authorize Loop and provision the Machine and Agent.
- 🧩 **Plugin-owned Loop Daemon**: verifies its bundled platform archive and runs one headless daemon in a private profile; reuses a running instance only when the receipt matches the same packaged daemon.
- 🔌 **Attached `deepseek-harness` Runtime Bridge**: pure HTTP/SSE attachment so Loop dispatches agent turns directly into live DSH sessions.
- 🛠️ **Native Loop tools**: local DSH root sessions get scoped Exec / MCP capabilities through daemon admission; subagents inherit parent authority, and Loop owns business authorization and Agent attribution.
- 🔄 **Bidirectional session sync**: syncs local DSH turns back to Loop (`synced` / `local_only`) and maps incoming channels, threads, and DMs into matching workspaces. Host-created DSH sessions default to `local_only`; local conversations are uploaded only after a session is explicitly switched to `synced`.

## 🚀 Quick Start

### 1. Install the plugin

**Recommended: install from the DSH plugin market**

1. Open **Plugins → Plugin Market** in DSH;
2. Search for **Loop** or **loop-dsh**;
3. Click **Install**, then **Enable**.

**Manual install (fallback)**

1. Download `loop-dsh.tgz` from the [latest release](https://github.com/pingkai-loop/loop-dsh/releases/latest);
2. DSH Desktop: **Plugins → Add plugin** → enter the absolute path to the `.tgz` → install and enable;
3. Web / headless: `dsh plugin --profile <profile-name> add /absolute/loop-dsh.tgz`.

### 2. Sign in to Loop

Open **Settings → Loop**, choose the Loop server and sign in. The panel shows the current workspace, Agent, connection, and sync state, with reconnect, disconnect, upgrade, and workspace navigation.

CLI users can sign in on the same DSH home:

```bash
loop-dsh login --server-url https://loop.example.com --dsh-home /absolute/dsh-home
```

### 3. Start working

After sign-in the plugin finishes the rest automatically: provisions / reuses a private `loop daemon`, joins the workspace Machine, provisions a standard Agent, and attaches the `deepseek-harness` Runtime with bidirectional session sync. You can then use Loop models, Skills, knowledge, and tools directly inside DSH.

## 📋 Requirements

| Component | Requirement |
| --- | --- |
| DeepSeek Harness | `>=0.2.2-rc.5` (compatible with `0.2.3-alpha.3+`) |
| Node.js | `>=24.9.0` |
| Loop Server | Loop `main` with `/api/local/v1` daemon support, external OAuth / embedded-page fixes, incoming direct channel `@mention` mapping, and machine binding deduplication |

## 🔧 CLI Usage

```bash
# Configure the Loop server URL and an optional binary override
npx loop-dsh configure --server-url https://loop.example.com --dsh-home /absolute/dsh-home

# Authenticate via OAuth PKCE, bootstrap Machine + Agent, and start/connect the loop daemon
npx loop-dsh login --server-url https://loop.example.com --dsh-home /absolute/dsh-home

# Inspect current plugin, daemon, and runtime attachment status
npx loop-dsh status --dsh-home /absolute/dsh-home

# Toggle local-only privacy mode for a specific DSH session
npx loop-dsh sync-mode --session session-1234 --mode local_only --dsh-home /absolute/dsh-home

# Self-upgrade the headless loop daemon binary
npx loop-dsh upgrade --dsh-home /absolute/dsh-home
```

## 🔄 Updating

Install the new version directly in **Settings → Plugins** — no need to uninstall first. The updated plugin replaces an idle older daemon and reconnects with the saved Machine. You can also select **Upgrade Loop Daemon** in **Settings → Loop**, or run `loop-dsh upgrade`.

## ❓ FAQ

**Q: Do I need to uninstall before upgrading?**

A: No. Install the new version directly in Plugins; it overwrites the old one and reconnects automatically.

**Q: Where is data stored?**

A: The private profile defaults to `<stateDir>/daemon`; with an explicit data root it uses `<root>/dsh-daemon`. The verified executable lives at `bin/<archive-sha256>/loop` (`loop.exe` on Windows).

**Q: What is `local_only`?**

A: It prevents local transcript upload to Loop. Disconnecting only disables this plugin's attachment — it does not delete shared Machine credentials or stop the shared daemon.

## 📚 Documentation

- [`docs/external-integration-api.html`](./docs/external-integration-api.html) — Loop external integration API reference.
- [`SPECS.md`](./SPECS.md) — architecture, daemon bridge protocol, and product specifications.
- [`docs/architecture.md`](./docs/architecture.md) — system topology, source module map, and local state layout.
- [`docs/super-agent-api.html`](./docs/super-agent-api.html) — offline Chinese Super Agent guide.
- [`AGENTS.md`](./AGENTS.md) — contributor and coding-agent working rules.

## 🛠️ Development & Verification

```bash
npm run bootstrap
npm run check
npm test
```

When `/tmp/loop-headless` (or `LOOP_HEADLESS_BIN`) is present, `npm test` also drives a real daemon through simulated OAuth/server/host flows. See [the acceptance matrix](docs/testing/daemon-runtime-acceptance.md).

## 📜 License

Apache License 2.0 — see [LICENSE](LICENSE).
