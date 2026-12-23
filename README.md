# Loop for DeepSeek Harness（`@pingkai/loop-dsh`）

[中文](README.md) · [English](README.en.md)

> 把 Loop 装进 DeepSeek Harness：搜索团队知识、使用 Loop 模型与 Skills、指派任务、追踪进度、运行工作流，都在同一个对话里完成。

`@pingkai/loop-dsh` 将 DeepSeek Harness（DSH）原生接入 Loop 的统一 **Machine + `loop daemon` + 附加 `deepseek-harness` Runtime + 标准 `Agent`** 架构。安装并登录后，DSH 里的每个会话都能直接获得 Loop 的工作区、Agent、模型、Skills、知识库与 MCP 工具能力，并与 Loop 双向同步会话和任务状态。

## ✨ 特性

- 🔐 **OAuth 2.1 + PKCE 登录引导**：安全地完成 Loop 账号授权，并配置 Machine 与 Agent。
- 🧩 **插件自管 Loop Daemon**：插件校验内置的平台压缩包，并在自己的私有 profile 中启动一个 headless daemon；仅当收据指向同一个打包 daemon 时才会复用运行中的实例。
- 🔌 **附加 `deepseek-harness` Runtime Bridge**：通过纯 HTTP/SSE 把 DSH 会话附加到 Loop，让 Loop 的 Agent 回合直接进入实时 DSH 会话。
- 🛠️ **原生 Loop 工具**：本地 DSH 根会话通过 daemon 准入获得受限的 Exec / MCP 能力；子代理继承父代理权限，业务授权与 Agent 归属由 Loop 统一管理。
- 🔄 **双向会话同步**：把本地 DSH 回合同步回 Loop（`synced` / `local_only` 可选），并把入站 channel / thread / DM 映射到对应工作区。本地新建的 DSH 会话默认使用 `local_only`；只有显式切换为 `synced` 后，会话内容才会上传。

## 🚀 快速开始

### 1. 安装插件

**推荐：从 DSH 插件市场安装**

1. 打开 DSH 的 **Plugins → 插件市场**；
2. 搜索 **Loop** 或 **loop-dsh**；
3. 点击 **安装**，安装完成后点击 **启用**。

**手动安装（备用）**

1. 从 [最新 Release](https://github.com/pingkai-loop/loop-dsh/releases/latest) 下载 `loop-dsh.tgz`；
2. DSH Desktop：**Plugins → Add plugin** → 输入 `.tgz` 的绝对路径 → 安装并启用；
3. Web / headless：`dsh plugin --profile <profile-name> add /absolute/loop-dsh.tgz`。

### 2. 登录 Loop

打开 **Settings → Loop**，选择 Loop 服务器并登录。面板会显示当前工作区、Agent、连接与同步状态，并提供重连、断开、升级与工作区导航。

CLI 用户可在同一个 DSH home 上登录：

```bash
loop-dsh login --server-url https://loop.example.com --dsh-home /absolute/dsh-home
```

### 3. 开始使用

登录后，插件会自动完成剩余配置：配置 / 复用私有 `loop daemon`、加入工作区 Machine、配置标准 Agent，并附加 `deepseek-harness` Runtime 与双向会话同步。之后在 DSH 里就能直接使用 Loop 的模型、Skills、知识库与工具。

## 📋 环境要求

| 组件 | 要求 |
| --- | --- |
| DeepSeek Harness | `>=0.2.2-rc.5`（兼容 `0.2.3-alpha.3+`） |
| Node.js | `>=24.9.0` |
| Loop Server | 带 `/api/local/v1` daemon 支持、外部 OAuth / 内嵌页面修复、入站直接 channel `@mention` 映射与机器绑定去重的 Loop `main` |

## 🔧 CLI 用法

```bash
# 配置 Loop 服务器地址与可选的二进制覆盖
npx loop-dsh configure --server-url https://loop.example.com --dsh-home /absolute/dsh-home

# 通过 OAuth PKCE 认证、引导 Machine + Agent，并启动/连接 loop daemon
npx loop-dsh login --server-url https://loop.example.com --dsh-home /absolute/dsh-home

# 查看当前插件、daemon 与运行时附加状态
npx loop-dsh status --dsh-home /absolute/dsh-home

# 为指定 DSH 会话切换 local-only 隐私模式
npx loop-dsh sync-mode --session session-1234 --mode local_only --dsh-home /absolute/dsh-home

# 自升级 headless loop daemon 二进制
npx loop-dsh upgrade --dsh-home /absolute/dsh-home
```

## 🔄 更新

在 DSH 的 **Settings → Plugins** 中直接安装新版本即可，无需先卸载。新版加载后会自动替换空闲的旧私有 daemon，并使用已保存的 Machine 重新连接。你也可以在 **Settings → Loop** 中选择 **Upgrade Loop Daemon**，或运行 `loop-dsh upgrade`。

## ❓ 常见问题

**Q：升级需要卸载重装吗？**

A：不需要。直接在 Plugins 里安装新版，它会覆盖旧版并自动重连。

**Q：数据存在哪里？**

A：私有 profile 默认为 `<stateDir>/daemon`；显式指定数据根目录时使用 `<root>/dsh-daemon`。校验过的可执行文件位于 `bin/<archive-sha256>/loop`（Windows 上为 `loop.exe`）。

**Q：`local_only` 是什么？**

A：它会阻止把本地会话记录上传到 Loop。断开连接只会停用本插件的附加，不会删除共享的 Machine 凭据或停止共享 daemon。

## 📚 文档

- [`docs/external-integration-api.html`](./docs/external-integration-api.html) — **Loop 外部接入 API 文档**（左侧导航、离线内联 SVG 架构与时序图、`/api/local/v1/*` 参数级接口参考、curl/Python/Node.js 示例）。
- [`SPECS.md`](./SPECS.md) — 架构、daemon 桥接协议与产品规范。
- [`docs/architecture.md`](./docs/architecture.md) — 系统拓扑、源码模块地图与本地状态布局。
- [`docs/super-agent-api.html`](./docs/super-agent-api.html) — 离线中文 Super Agent 指南，含完整 Exec/MCP schema 与代码示例。
- [`AGENTS.md`](./AGENTS.md) — 贡献者与编码代理的工作规则与防回归护栏。

## 🛠️ 开发与验证

```bash
npm run bootstrap
npm run check
npm test
```

当存在 `/tmp/loop-headless`（或 `LOOP_HEADLESS_BIN`）时，`npm test` 还会驱动一个真实 daemon 跑模拟的 OAuth/server/host 流程。详见 [验收矩阵](docs/testing/daemon-runtime-acceptance.md)。

## 📜 License

Apache License 2.0 — 见 [LICENSE](LICENSE)。
