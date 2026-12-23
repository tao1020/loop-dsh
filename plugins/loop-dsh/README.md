# Loop for DeepSeek Harness

把 DeepSeek Harness 接入 Loop：搜索团队知识、使用 Loop 模型与 Skills、指派任务、追踪进度、双向同步会话——都在同一个对话里。

## 快速开始

1. **安装插件**：在 DSH 的 **Plugins → 插件市场** 搜索 **Loop** / **loop-dsh** 安装；或从 Release 下载 `loop-dsh.tgz` 后手动安装。
2. **登录**：打开 **Settings → Loop**，选择 Loop 服务器并登录。
3. **开始使用**：插件会自动配置私有 Loop Daemon、附加 `deepseek-harness` Runtime，并开启双向会话同步。

## 特性

- 🔐 OAuth 2.1 + PKCE 登录引导
- 🧩 插件自管 Loop Daemon（内置平台压缩包、自动校验）
- 🔌 附加 `deepseek-harness` Runtime Bridge（纯 HTTP/SSE）
- 🛠️ 原生 Loop 工具（受限 Exec / MCP，子代理继承父代理权限）
- 🔄 双向会话同步（`synced` / `local_only`、入站 channel/thread/DM 映射、回声抑制）

## 环境要求

- DeepSeek Harness **`>=0.2.2-rc.5`**（兼容 `0.2.3-alpha.3+`）
- Node.js **`>=24.9.0`**

## 更新

直接在 **Settings → Plugins** 安装新版本即可，无需卸载。新版会自动替换空闲的旧 daemon，并用已保存的 Machine 重新连接。

## CLI

```bash
npx loop-dsh status --dsh-home /absolute/dsh-home
```

## 隐私

`local_only` 会阻止上传本地会话记录；断开连接不会删除共享的 Machine 凭据或停止共享 daemon。
