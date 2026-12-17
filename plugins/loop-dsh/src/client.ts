import { loopReferenceUrl, loopReferenceRule, parseLoopReferenceUrl } from "./resource-links.js";
import type { LoopReferenceNode } from "./resource-links.js";
export { loopReferenceUrl } from "./resource-links.js";
import {
  fallbackServerSubterm,
  parseCatalogQuery,
  rankCatalogEntries,
  type CatalogEntry,
  type CatalogIdentity,
  type CatalogPage,
  type CatalogReference,
} from "./catalog.js";
import { loopPages, loopPanelId, loopPageUrl, loopPageFrameName } from "./navigation.js";
import type { LoopPage } from "./navigation.js";
import { createElement as h, useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { CSSProperties, ReactNode } from "react";
import type { ConnectionView } from "./connection-ui.js";
import type { LocalSessionView } from "./service.js";
import type { HostRuntimeBridgeStatus } from "./daemon-manager.js";

export const en = {
  title: "Loop", description: "Connect this DeepSeek Harness to your Loop workspace.",
  useAccessToken: "Use Access Token", accessToken: "Access Token", connectWithToken: "Connect",
  accessTokenHelp: "Create a token in Loop Agent Settings → Access Tokens.",
  tokenLoginFailed: "Access Token sign-in failed. Check the token and Loop server address.",
  server: "Loop server", login: "Sign in to Loop", disconnect: "Disconnect",
  reconnect: "Reconnect", cancel: "Cancel sign-in", continue: "Open authorization in browser", loading: "Loading…",
  starting: "Preparing sign-in…", authorizing: "Waiting for authorization in your browser…", connecting: "Connecting to Loop…",
  connected: "Connected", disconnected: "Not connected", daemonReady: "Waiting for the DSH runtime",
  toolsConnecting: "Preparing Loop tools…",
  serverConnecting: "Local runtime attached; connecting to the Loop server…",
  serverDisconnected: "Local runtime attached; the Loop server connection is offline",
  serverRevoked: "Loop server authorization was revoked. Sign in again.",
  serverUnknown: "Local runtime attached; Loop server connection is not confirmed",
  openWorkspace: "Open Loop workspace",
  openingResource: "Opening Loop resource…", resourceUnavailable: "Could not open this Loop resource.",
  upgrade: "Upgrade Loop Daemon", upgradePending: "Waiting for daemon update",
  upgradeHelp: "If another DSH host uses this profile, finish its work and close it. Loop will reconnect after the update.",
  cancelled: "Sign-in cancelled", error: "Connection failed", workspace: "Workspace", agent: "Agent", machine: "Machine", superAgent: "Super Agent", untitledSession: "New session",
  sync: "New sessions stay local unless you opt them in. Sessions set to local only: {count}.",
  inactive: "Synchronization is paused while disconnected.",
  deliveryTitle: "Local message delivery (whole Daemon)", deliveryClear: "No queued or failed local messages.",
  deliveryPending: "{pending} messages are waiting to sync. They have not been confirmed in Loop.",
  deliveryFailed: "{failed} messages failed to sync; {pending} are still waiting. A confirmed link does not mean these messages were delivered.",
  deliveryUnavailable: "Message delivery status is unavailable. Delivery has not been confirmed.",
  deliveryAccess: "Loop no longer permits this delivery. Check the destination and your access in Loop.",
  deliveryMissing: "Loop could not find the destination. Check it in Loop before linking future messages again.",
  deliveryOffline: "The Loop server connection is offline; queued messages wait for reconnection.",
  deliveryRetry: "The Daemon will retry temporary failures under its normal recovery policy.",
  deliveryRejected: "Loop rejected delivery. Check the destination or reconnect after updating Loop. Earlier failed messages are not moved to a new target.",
  sessions: "Local sessions", refreshSessions: "Refresh sessions", selectSession: "Choose an open DSH session",
  noSessions: "Open a local DSH session to manage its sharing.", sessionPrivacy: "Session privacy", syncedMode: "Sync to Loop", localOnlyMode: "Local only",
  sharedTarget: "Also shared with", stopSharing: "Stop sharing with this target",
  syncHelp: "Sessions stay local by default. Turn on Sync to Loop per session to share its messages.",
  managePrivacy: "Choose which sessions sync", privacyHelp: "Local only stops automatic chat sync. Explicit requests to Loop can still send the content needed for that action.",
  syncSwitchLabel: "Loop sync", syncSwitchTitle: "Sync this session to Loop",
  syncSwitchOn: "On", syncSwitchOff: "Off",
  syncSwitchOffHelp: "Off: this session stays local; messages are not synced to Loop.",
  syncSwitchOnHelp: "On: local messages in this session are synced to Loop. Turn off to stop syncing.",
  connectionOptions: "Manage connection", changeServer: "Change server", changeServerHelp: "Changing servers requires signing in again. Your existing conversations are kept.",
  disconnectHelp: "Disconnect Loop from this DSH. Local conversations are kept; automatic synchronization pauses.",
  confirmDisconnect: "Disconnect Loop?", keepConnection: "Keep connected", back: "Back", returnChat: "Back to chat", reload: "Reload", pageUnsupported: "This Loop server did not grant embedded page sign-in. Once the server is updated, authorize this app again.", pageAuthorization: "Sign in through your browser to view this page in DSH.", pageLoading: "Loading Loop…", pageSlow: "Loading is taking longer than expected. Reload to try again.",
  syncTitle: "Conversation sync", healthySync: "No messages waiting to sync.", connectionDetails: "Connection", moreLoop: "Loop", serverChanged: "Sign in to the new server",

};
export const zh: Record<keyof typeof en, string> = {
  title: "Loop", description: "将此 DeepSeek Harness 连接到你的 Loop 工作区。",
  useAccessToken: "使用访问令牌连接", accessToken: "访问令牌", connectWithToken: "连接",
  accessTokenHelp: "在 Loop 的 Agent 设置 → 访问令牌中创建令牌。",
  tokenLoginFailed: "访问令牌连接失败，请检查令牌和 Loop 服务地址。",
  server: "Loop 服务地址", login: "登录 Loop", disconnect: "断开连接",
  reconnect: "重新连接", cancel: "取消登录", continue: "在浏览器中继续授权", loading: "正在加载…",
  starting: "正在准备登录…", authorizing: "等待在浏览器中完成授权…", connecting: "正在连接 Loop…",
  connected: "已连接", disconnected: "未连接", daemonReady: "正在恢复本机连接",
  toolsConnecting: "正在准备 Loop 工具…",
  serverConnecting: "正在连接 Loop…",
  serverDisconnected: "Loop 连接已离线",
  serverRevoked: "Loop 服务器授权已撤销，请重新登录。",
  serverUnknown: "正在确认连接状态",
  openWorkspace: "打开 Loop 工作区",
  openingResource: "正在打开 Loop 资源…", resourceUnavailable: "无法打开此 Loop 资源。",
  upgrade: "更新连接组件", upgradePending: "等待更新连接组件",
  upgradeHelp: "如果其他 DSH 实例正在使用同一份配置，请等任务完成后关闭那些实例。更新完成后，Loop 会自动重连。",
  cancelled: "已取消登录", error: "连接失败", workspace: "工作区", agent: "Agent", machine: "设备", superAgent: "超级智能体", untitledSession: "新会话",
  sync: "新会话默认仅本地；只有手动开启的会话才同步。已设置为仅本地的会话：{count}。",
  inactive: "断开连接期间暂停同步。",
  deliveryTitle: "本地消息投递（整个 Daemon）", deliveryClear: "当前没有排队或失败的本地消息。",
  deliveryPending: "有 {pending} 条消息等待同步，尚未确认写入 Loop。",
  deliveryFailed: "有 {failed} 条消息同步失败，另有 {pending} 条等待处理。关联已确认不代表这些消息已送达。",
  deliveryUnavailable: "暂时无法读取消息投递状态，尚不能确认消息已送达。",
  deliveryAccess: "Loop 已不允许此次投递，请在 Loop 中检查目标及你的访问权限。",
  deliveryMissing: "Loop 找不到投递目标，请先在 Loop 中检查，再关联后续消息。",
  deliveryOffline: "Loop 服务器连接已离线，排队消息正在等待重新连接。",
  deliveryRetry: "Daemon 会按原有恢复策略重试临时失败。",
  deliveryRejected: "Loop 拒绝了投递。请检查目标，或更新 Loop 后重新连接。此前失败消息不会搬到新目标。",
  sessions: "本地会话", refreshSessions: "刷新会话", selectSession: "选择已打开的 DSH 会话",
  noSessions: "打开一个本地 DSH 会话后，可在这里管理共享。", sessionPrivacy: "会话隐私", syncedMode: "同步到 Loop", localOnlyMode: "仅本地",
  sharedTarget: "同时共享到", stopSharing: "停止向此目标共享",
  syncHelp: "会话默认仅保留在本地；需要对某个会话开启“同步到 Loop”才会共享消息。",
  managePrivacy: "管理会话同步", privacyHelp: "“仅本地”关闭聊天的自动同步；主动让 Agent 操作 Loop 时，仍会发送该操作所需的内容。",
  syncSwitchLabel: "Loop 同步", syncSwitchTitle: "把当前会话同步到 Loop",
  syncSwitchOn: "开启", syncSwitchOff: "关闭",
  syncSwitchOffHelp: "关闭：当前会话仅保留在本地，不同步到 Loop。",
  syncSwitchOnHelp: "开启：当前会话之后的本地消息会同步到 Loop。关闭即可停止同步。",
  connectionOptions: "连接管理", changeServer: "更换服务", changeServerHelp: "更换服务后需要重新登录。已有会话会保留。",
  disconnectHelp: "断开此 DSH 与 Loop 的连接，暂停自动同步。本地会话不会删除。",
  confirmDisconnect: "断开 Loop 连接？", keepConnection: "保持连接", back: "返回", returnChat: "返回聊天", reload: "重新加载", pageUnsupported: "当前 Loop 服务端没有提供面板登录授权。服务端更新后，可点下方按钮重新授权。", pageAuthorization: "请在系统浏览器中授权，完成后即可在这里查看此页面。", pageLoading: "正在加载 Loop…", pageSlow: "加载时间较长，可以重新加载。",
  syncTitle: "会话同步", healthySync: "没有等待同步的消息。", connectionDetails: "当前连接", moreLoop: "Loop", serverChanged: "登录新服务",

};
type LocaleKey = keyof typeof en;
type Call = <T>(endpoint: string, payload?: object, signal?: AbortSignal) => Promise<T>;
interface PanelProps { t: (key: LocaleKey) => string; call: Call }
interface ClientContext {
  uiConversation: { userText: { register(rule: typeof loopReferenceRule): () => void } };
  inputTriggers: { registerSource(source: CatalogSource): () => void };
  on(event: string, listener: () => void): () => void;
  effect(setup: () => (() => unknown) | undefined, label?: string): unknown;
  locale: { register(namespace: string, values: object): () => void; bind(namespace: string): (key: LocaleKey) => string };
  slots: {
    inject(name: string, setup: () => unknown): unknown;
    register<P extends object>(options: object, component: (props: P) => ReactNode): unknown;
  };
  sidebarRightTabs: { register(definition: object): () => void };
  sidebarRight: { openResource(address: string, options?: { kind: string }): unknown; openTab(kind: string, options: { params: { url: string } }): unknown };
  layout: { selectPanel(id: string | null): void; panelInfo: { getSnapshot(): { activePanelId: string | null }; subscribe(listener: () => void): () => void } };
  connection: { rpc: { call(channel: string, endpoint: string, payload: object, signal?: AbortSignal): Promise<{ ok: true; value: unknown } | { ok: false; error: { message: string } }> } };
}

export function LoopReferenceChip({ node, interactive, openReference }: { node: LoopReferenceNode; interactive: boolean; openReference(url: string): void }): ReactNode {
  const { label, url, kind } = node.data;
  const people = kind === "agent" || kind === "member" || kind === "user";
  const style: CSSProperties = { display: "inline-flex", alignItems: "baseline", gap: 4, maxWidth: "100%",
    padding: "1px 6px", borderRadius: 5, font: "inherit", color: "var(--dsw-alias-label-primary,inherit)",
    background: "var(--dsw-alias-interactive-bg-hover,#8882)", border: 0, cursor: interactive ? "pointer" : undefined, textDecoration: "none", overflowWrap: "anywhere" };
  const props = { style, title: `Loop · ${label}`, "data-loop-reference": kind };
  const contents = [h("span", { key: "icon", "aria-hidden": true, style: { opacity: .65 } }, people ? "@" : "↗"), people ? label.replace(/^@/, "") : label];
  return interactive ? h("button", { ...props, type: "button", onClick: (event: import("react").MouseEvent<HTMLButtonElement>) => {
    if (event.detail > 1 || (event.detail !== 0 && event.currentTarget.ownerDocument.getSelection()?.isCollapsed === false)) return;
    openReference(url);
  } }, ...contents)
    : h("span", props, ...contents);
}

const fieldStyle: CSSProperties = { display: "block", width: "100%", boxSizing: "border-box", padding: 8, margin: "6px 0 12px", font: "inherit", color: "inherit", background: "transparent", border: "1px solid #8886", borderRadius: 6 };

const SESSION_SYNC_EVENT = "loop-dsh/session-sync-mode";
const loopSyncSwitchStyles = `
.loop-sync-toggle{display:inline-flex;align-items:center;justify-content:center;width:1.75rem;height:1.75rem;padding:0;box-sizing:border-box;font:inherit;line-height:1;color:var(--dsw-alias-label-secondary,#6b7280);background:transparent;border:1px solid var(--dsw-alias-border-l2,#c7c7cc);border-radius:.45rem;cursor:pointer;transition:color .15s,border-color .15s,background-color .15s}
.loop-sync-toggle:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,#8881)}
.loop-sync-toggle svg{display:block;width:1.05rem;height:1.05rem}
.loop-sync-toggle[aria-pressed=true]{color:var(--dsw-alias-state-business-primary,#4c8bf5);border-color:var(--dsw-alias-state-business-primary,#4c8bf5);background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#4c8bf5) 10%,transparent)}
.loop-sync-toggle:disabled{opacity:.55;cursor:default}
.loop-sync-toggle:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary,#4c8bf5);outline-offset:2px}
.loop-sync-error{color:#d9534f;font-weight:600}
`;
const LOOP_SYNC_ICON_PATHS = [
  "M7 4.8C5.5 5.8 4.4 8.6 4 11.8C3.7 15 5.6 17.6 8.8 18.8C12.2 20 16.5 19.4 18.8 16.8C21 14.2 21 10.4 18.6 8C16.4 5.8 12.8 5.4 9.4 5.2C8.5 5.1 7.6 4.9 7 4.8Z",
  "M7.4 8.4C9 8 11.4 8.2 13.4 8.8C15.2 9.3 16.8 10 17.8 11.2C18.8 13 17.6 15.4 16 16.6C14 18 10.6 18 8.6 17C6.6 15.8 5.4 13.6 5.4 11.6C5.4 10.2 6.2 9 7.4 8.4Z",
  "M7.2 4.8C7.4 6.2 8.4 7.6 9.8 8.4C11 9 12.6 9.4 14 9.0",
];

const loopUiStyles = `
.loop-settings{max-width:680px;padding:24px;box-sizing:border-box;font-size:14px;line-height:1.6;color:var(--dsw-alias-label-primary,inherit)}
.loop-settings h2{font-size:23px;margin:0;font-weight:650}.loop-settings h3{font-size:14px;margin:0;font-weight:600}
.loop-settings p{margin:8px 0}.loop-heading{margin-bottom:22px}.loop-muted{color:var(--dsw-alias-label-secondary,#777)}
.loop-card{padding:20px;border:1px solid var(--dsw-alias-border-l3,#8883);border-radius:14px;margin-bottom:16px}
.loop-row{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}
.loop-status{border-radius:20px;padding:3px 10px;font-size:12px;font-weight:600;max-width:100%}.loop-status.good{color:var(--dsw-alias-state-success-primary,#167343);background:var(--dsw-alias-state-success-tertiary,#20985d18)}.loop-status.waiting{color:#9b6806;background:#c8881218}.loop-status.bad{color:#b74336;background:#b7433614}.loop-status.neutral{background:#8881;color:var(--dsw-alias-label-secondary,#777)}
.loop-identity{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:16px;margin:20px 0 10px}.loop-identity dt{font-size:12px;color:var(--dsw-alias-label-secondary,#777)}.loop-identity dd{margin:3px 0 0;font-weight:550;overflow-wrap:anywhere}
.loop-address{font-size:12px;overflow-wrap:anywhere}.loop-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:12px}
.loop-button{font:inherit;font-size:13px;padding:7px 12px;border:1px solid var(--dsw-alias-border-l3,#8884);border-radius:8px;background:transparent;color:inherit;cursor:pointer;text-decoration:none;display:inline-flex;align-items:center;justify-content:center;gap:6px}
.loop-button.primary{background:var(--dsw-alias-button-primary-fill,#292929);color:var(--dsw-alias-label-primary-foreground,#fff);border-color:transparent}.loop-button.danger{color:#b74336}.loop-button:disabled{opacity:.45;cursor:not-allowed}
.loop-button:hover:not(:disabled),.loop-more-item:hover{background:var(--dsw-alias-interactive-bg-hover,#8882)}.loop-button.primary:hover:not(:disabled){filter:brightness(.92);background:var(--dsw-alias-button-primary-fill,#292929)}
.loop-button:focus-visible,.loop-more-item:focus-visible,.loop-settings summary:focus-visible{outline:2px solid #5689d0;outline-offset:2px}
.loop-settings summary{cursor:pointer;font-weight:500;padding:10px 0 0}.loop-privacy{padding-top:14px}.loop-server-form{margin-top:16px}.loop-management{padding:4px 4px 20px}.loop-error{color:#b74336;overflow-wrap:anywhere}.loop-warning{background:#b9831110;border-radius:8px;padding:12px;margin-top:12px;overflow-wrap:anywhere}
.loop-server-form details{margin-top:10px}.loop-server-form summary{padding:0}.loop-server-form form{padding-top:8px}
.loop-more-item{display:flex;align-items:center;gap:10px;width:100%;padding:8px 12px;border:0;background:transparent;color:var(--dsw-alias-label-primary,inherit);font:inherit;font-size:14px;border-radius:6px;cursor:pointer;text-align:start}.loop-more-item[aria-current=page]{background:var(--dsw-alias-interactive-bg-hover,#8882)}
.loop-page{display:flex;flex-direction:column;height:100%;min-height:0;width:100%;background:var(--dsw-alias-background-primary,transparent)}.loop-page header{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;padding:10px 16px;border-bottom:1px solid var(--dsw-alias-border-l3,#8883)}.loop-page-notice{padding:16px;font-size:14px}.loop-page header .loop-actions{margin:0}.loop-page-title{display:flex;gap:10px;align-items:center}
@media(max-width:600px){.loop-settings{padding:16px}.loop-card{padding:16px}}
`;

export function formatLocalSessionLabel(session: Pick<LocalSessionView, "dshSessionId" | "title">, t: PanelProps["t"]): string {
  const title = session.title?.trim();
  if (title && title !== session.dshSessionId) return title;
  const compactId = session.dshSessionId.replace(/^session-/i, "").slice(0, 8);
  return compactId ? `${t("untitledSession")} (${compactId})` : session.dshSessionId;
}

function LocalSessionsPanel({ t, call }: PanelProps) {
  const [sessions, setSessions] = useState<LocalSessionView[]>([]);
  const [sessionId, setSessionId] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const selected = sessions.find(session => session.dshSessionId === sessionId);
  const refresh = async (signal?: AbortSignal) => {
    const next = await call<LocalSessionView[]>("sessions", {}, signal);
    if (!signal?.aborted) { setSessions(next); setSessionId(current => next.some(session => session.dshSessionId === current) ? current : next[0]?.dshSessionId ?? ""); }
  };
  useEffect(() => {
    const abort = new AbortController();
    void refresh(abort.signal).catch(failure => { if (!abort.signal.aborted) setError(String(failure)); });
    return () => abort.abort();
  }, [call]);
  return h("div", { className: "loop-privacy" },
    h("div", { className: "loop-row", style: { marginBottom: 8 } },
      sessions.length > 0 ? h("label", { htmlFor: "loop-dsh-local-session" }, t("selectSession")) : h("span", { className: "loop-muted" }, t("noSessions")),
      h("button", { type: "button", className: "loop-button", disabled: busy, onClick: () => {
        setBusy(true); setError("");
        void refresh().catch(failure => setError(failure instanceof Error ? failure.message : String(failure))).finally(() => setBusy(false));
      } }, t("refreshSessions"))),
    sessions.length === 0 ? null : h("div", null,
      h("select", { id: "loop-dsh-local-session", value: sessionId, disabled: busy, style: fieldStyle,
        onChange: (event: { target: { value: string } }) => { setSessionId(event.target.value); setError(""); } },
        ...sessions.map(session => h("option", { key: session.dshSessionId, value: session.dshSessionId }, formatLocalSessionLabel(session, t)))),
      selected ? h("div", null,
        h("label", { htmlFor: "loop-dsh-session-privacy" }, t("sessionPrivacy")),
        h("select", { id: "loop-dsh-session-privacy", value: selected.syncMode, disabled: busy, style: fieldStyle,
          onChange: (event: { target: { value: string } }) => {
            const syncMode = event.target.value;
            setBusy(true); setError("");
            void call("session-sync-mode", { dshSessionId: selected.dshSessionId, syncMode }).then(() => {
              window.dispatchEvent(new Event(SESSION_SYNC_EVENT));
              return refresh();
            })
              .catch(failure => setError(failure instanceof Error ? failure.message : String(failure))).finally(() => setBusy(false));
          } }, h("option", { value: "synced" }, t("syncedMode")), h("option", { value: "local_only" }, t("localOnlyMode"))),
        h("p", { className: "loop-muted" }, t("privacyHelp")),
        selected.binding?.association ? h("div", { className: "loop-warning" },
          h("p", null, t("sharedTarget"), " · ", selected.binding.association.title || selected.binding.association.target),
          h("button", { type: "button", className: "loop-button", disabled: busy, onClick: () => {
            setBusy(true); setError("");
            void call("session-association", { dshSessionId: selected.dshSessionId, expectedGeneration: selected.binding?.associationGeneration ?? 0, association: null })
              .then(() => refresh()).catch(failure => setError(String(failure))).finally(() => setBusy(false));
          } }, t("stopSharing"))) : null) : null),
    error ? h("p", { role: "alert", className: "loop-error" }, error) : null);
}

interface ComposerSyncSwitchProps {
  sessionId?: string;
  useSession: <T>(selector: (session: { subagent?: unknown }) => T) => T;
  call: Call;
  t: PanelProps["t"];
}

function ComposerSyncSwitch({ sessionId, useSession, call, t }: ComposerSyncSwitchProps): ReactNode {
  const isSubagent = Boolean(useSession(session => session.subagent));
  const target = sessionId && !isSubagent ? sessionId : "";
  const [mode, setMode] = useState<"synced" | "local_only" | undefined>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const sequence = useRef(0);
  const active = useRef("");
  useEffect(() => {
    active.current = target;
    setMode(undefined); setBusy(false); setError("");
    const load = () => {
      if (!target) return;
      const token = ++sequence.current;
      void call<{ syncMode: "synced" | "local_only" }>("session-sync-state", { dshSessionId: target }).then(state => {
        if (active.current === target && sequence.current === token) {
          setMode(state.syncMode);
          setError("");
        }
      }).catch(failure => {
        if (active.current === target && sequence.current === token) setError(failure instanceof Error ? failure.message : String(failure));
      });
    };
    load();
    window.addEventListener(SESSION_SYNC_EVENT, load);
    return () => {
      active.current = "";
      sequence.current++;
      window.removeEventListener(SESSION_SYNC_EVENT, load);
    };
  }, [target, call]);
  if (!target) return null;
  const checked = mode === "synced";
  const title = error ? `${t("syncSwitchTitle")}: ${error}` : checked ? t("syncSwitchOnHelp") : t("syncSwitchOffHelp");
  const toggle = async () => {
    if (!mode || busy || active.current !== target) return;
    const next = checked ? "local_only" : "synced";
    setBusy(true); setError("");
    try {
      await call("session-sync-mode", { dshSessionId: target, syncMode: next });
      if (active.current === target) {
        setMode(next);
        window.dispatchEvent(new Event(SESSION_SYNC_EVENT));
      }
    } catch (failure) {
      if (active.current === target) setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      if (active.current === target) setBusy(false);
    }
  };
  return h("span", { className: "loop-sync-switch", title, "data-disabled": String(!mode || busy) },
    h("style", null, loopSyncSwitchStyles),
    h("button", {
      type: "button",
      className: "loop-sync-toggle",
      "aria-label": `${t("syncSwitchLabel")} · ${checked ? t("syncSwitchOn") : t("syncSwitchOff")}`,
      "aria-pressed": checked,
      disabled: !mode || busy,
      title: `${title}`,
      onClick: () => void toggle(),
    },
    h("svg", {
      viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 1.5,
      strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": true,
    }, ...LOOP_SYNC_ICON_PATHS.map(d => h("path", { key: d, d })))),
    error ? h("span", { className: "loop-sync-error", role: "alert", title: error }, "!") : null);
}

export function connectionPresentation(view?: ConnectionView): { label: LocaleKey; connected: boolean } {
  if (!view) return { label: "loading", connected: false };
  const { status, login } = view;
  if (["starting", "authorizing", "connecting"].includes(login.phase)) return { label: login.phase as LocaleKey, connected: false };
  if (status.daemonUpgradeRequired) return { label: "upgradePending", connected: false };
  const attached = status.config.enabled !== false && status.bridgeConnected && status.bridgeStatus?.attached;
  if (attached) {
    const server = status.bridgeStatus?.serverConnection;
    const binding = status.config.binding;
    const matches = binding && server?.serverUrl?.replace(/\/+$/, "") === binding.serverUrl.replace(/\/+$/, "") && server.workspaceId === binding.workspaceId;
    const state = matches ? server?.state : "unknown";
    if (state === "connected") {
      if (status.connectionError) return { label: "error", connected: false };
      if (status.localSessionsConnecting) return { label: "toolsConnecting", connected: false };
      return { label: "connected", connected: true };
    }
    return { label: state === "revoked" ? "serverRevoked" : state === "connecting" ? "serverConnecting"
      : state === "disconnected" ? "serverDisconnected" : "serverUnknown", connected: false };
  }
  return { label: status.config.enabled !== false && status.daemonRunning ? "daemonReady" : "disconnected", connected: false };
}

export function syncDeliveryPresentation(status?: HostRuntimeBridgeStatus | null): { label: LocaleKey; pending: number; failed: number; reason?: LocaleKey; alert: boolean } {
  const sync = status?.localTurnSync;
  if (!sync || !Number.isSafeInteger(sync.pending) || sync.pending < 0 || !Number.isSafeInteger(sync.failed) || sync.failed < 0) return { label: "deliveryUnavailable", pending: 0, failed: 0, alert: true };
  const { pending, failed } = sync;
  if (!pending && !failed) return { label: sync.lastError ? "deliveryUnavailable" : "deliveryClear", pending, failed, alert: Boolean(sync.lastError) };
  const error = sync.lastError ?? "";
  const reason: LocaleKey = /\b(?:401|403)\b|owner|revok|forbidden/i.test(error) ? "deliveryAccess"
    : /\b404\b|not found/i.test(error) ? "deliveryMissing"
    : status?.serverConnection?.state === "disconnected" || status?.serverConnection?.state === "connecting" ? "deliveryOffline"
    : failed ? "deliveryRejected" : "deliveryRetry";
  return { label: failed ? "deliveryFailed" : "deliveryPending", pending, failed, reason, alert: failed > 0 };
}

// Web browsers require a user gesture to reserve a tab before the owner RPC.
// DSH Desktop sends the actual HTTP(S) URL to the operating system.
async function openBrowserAfter(resolveUrl: () => Promise<string | undefined>) {
  const tab = window.location.protocol === "dsh-app:" ? null : window.open("about:blank", "_blank");
  if (tab) tab.opener = null;
  try {
    const url = await resolveUrl();
    if (!url) { tab?.close(); return; }
    if (tab) {
      if (!tab.closed) tab.location.replace(url);
    } else {
      window.open(url, "_blank", "noopener,noreferrer");
    }
  } catch (error) {
    tab?.close();
    throw error;
  }
}

function AccessTokenForm({ t, disabled, open, onOpenChange, onEdit, submit }: {
  t: PanelProps["t"]; disabled: boolean; open: boolean; onOpenChange: (open: boolean) => void;
  onEdit: () => void; submit: (accessToken: string) => void;
}) {
  const [token, setToken] = useState("");
  return h("details", { open, onToggle: (event: { currentTarget: HTMLDetailsElement }) => {
    const expanded = event.currentTarget.open;
    onOpenChange(expanded);
    if (!expanded) setToken("");
  } },
    h("summary", null, t("useAccessToken")),
    h("form", { onSubmit: (event) => {
      event.preventDefault();
      if (disabled || !token.trim()) return;
      setToken("");
      submit(token.trim());
    } },
      h("label", null, t("accessToken"), h("input", { type: "password", autoComplete: "off", placeholder: "loop_at_...", value: token,
        disabled, required: true, style: fieldStyle, onChange: (event) => { setToken(event.currentTarget.value); onEdit(); } })),
      h("p", { className: "loop-muted" }, t("accessTokenHelp")),
      h("button", { type: "submit", className: "loop-button", disabled: disabled || !token.trim() }, t("connectWithToken"))));
}

export function LoopPanel({ t, call, pageEntry = false }: PanelProps & { pageEntry?: boolean }) {
  const [view, setView] = useState<ConnectionView>();
  const [serverUrl, setServerUrl] = useState("");
  const [busy, setBusy] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const cancelRequested = useRef(false);
  const [error, setError] = useState("");
  const [pollError, setPollError] = useState("");
  const authorizeUrl = view?.login.authorizeUrl;
  const [editingServer, setEditingServer] = useState(false);
  const [tokenOpen, setTokenOpen] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);
  const [privacyOpen, setPrivacyOpen] = useState(false);
  const leaveServerEditor = () => {
    setEditingServer(false);
    setTokenOpen(false);
  };
  useEffect(() => {
    const abort = new AbortController();
    let pending = false;
    const refresh = async () => {
      if (pending || abort.signal.aborted) return;
      pending = true;
      try {
        const next = await call<ConnectionView>("status", {}, abort.signal);
        if (!abort.signal.aborted) {
          setView(next); setPollError("");
        }
      } catch (failure) {
        if (!abort.signal.aborted) setPollError(failure instanceof Error ? failure.message : String(failure));
      } finally { pending = false; }
    };
    void refresh();
    const timer = setInterval(() => { void refresh(); }, 1_500);
    return () => { clearInterval(timer); abort.abort(); };
  }, [call]);

  const configuredServer = view?.status.config.loopServerUrl;
  useEffect(() => {
    if (configuredServer) setServerUrl(configuredServer);
  }, [configuredServer]);

  const run = async (operation: () => Promise<void>) => {
    setBusy(true); setError("");
    try { await operation(); }
    catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)); }
    finally { setBusy(false); }
  };
  const login = () => {
    cancelRequested.current = false;
    void run(async () => {
      await openBrowserAfter(async () => {
        const { authorizeUrl } = await call<{ authorizeUrl: string }>("login", { serverUrl });
        return cancelRequested.current ? undefined : authorizeUrl;
      });
      if (cancelRequested.current) return;
      invalidateCatalogCaches();
      setView(await call<ConnectionView>("status"));
      leaveServerEditor();
    });
  };
  const cancelLogin = async () => {
    cancelRequested.current = true;
    setCancelling(true); setError("");
    try {
      setView(await call<ConnectionView>("cancel-login"));
    } catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)); }
    finally { setCancelling(false); }
  };
  const status = view?.status;
  const phase = view?.login.phase;
  useEffect(() => {
    if (phase === "connected") setTokenOpen(false);
  }, [phase]);
  const pendingLogin = phase === "starting" || phase === "authorizing" || phase === "connecting";
  const { connected, label } = connectionPresentation(view);
  const delivery = syncDeliveryPresentation(status?.bridgeStatus);
  const localOnlyCount = Object.values(status?.config.sessionSyncModes ?? {}).filter(mode => mode === "local_only").length;
  const message = error || pollError || view?.login.error || status?.connectionError || status?.modelCatalogError;
  const visibleError = message === "tokenLoginFailed" || message === en.tokenLoginFailed ? t("tokenLoginFailed") : message;
  const binding = status?.config.binding;
  const needsLogin = !binding || status?.config.enabled === false || label === "serverRevoked";
  const statusTone = connected ? "good" : visibleError || label === "serverRevoked" ? "bad" : binding || pendingLogin ? "waiting" : "neutral";
  const showServerForm = !pendingLogin && (needsLogin || editingServer || (pageEntry && !connected && !status?.daemonUpgradeRequired));
  const workspaceUrl = binding ? `${binding.serverUrl.replace(/\/+$/, "")}/w/${encodeURIComponent(binding.workspaceId)}` : undefined;
  return h("section", { "aria-label": t("title"), className: "loop-settings" },
    h("style", null, loopUiStyles),
    connected && binding && status?.config.oauth?.pageUserId ? h(LoopAuthenticatedPage, { key: status.config.oauth.grantId, serverUrl: binding.serverUrl, grantId: status.config.oauth.grantId, title: "Loop", t, call }) : null,
    h("header", { className: "loop-heading" }, h("h2", null, "Loop"), h("p", { className: "loop-muted" }, t("description"))),
    h("section", { className: "loop-card", "aria-label": t("connectionDetails") },
      h("div", { className: "loop-row" }, h("strong", null, t("connectionDetails")),
        h("span", { role: "status", "aria-live": "polite", className: `loop-status ${statusTone}` }, h("span", { "aria-hidden": true }, "●"), " ", t(label))),
      binding ? h("dl", { className: "loop-identity" },
        h("div", null, h("dt", null, t("workspace")), h("dd", null, binding.workspaceName || binding.workspaceId)),
        h("div", null, h("dt", null, t("agent")), h("dd", null,
          binding.displayName || binding.agentName,
          binding.isSuperAgent ? h("span", { className: "loop-status neutral", style: { marginInlineStart: 6, fontWeight: 500 } }, t("superAgent")) : null)),
        binding.machineName ? h("div", null, h("dt", null, t("machine")), h("dd", null, binding.machineName)) : null) : null,
      !showServerForm && status?.config.loopServerUrl ? h("p", { className: "loop-muted loop-address" }, status.config.loopServerUrl) : null,
      showServerForm ? h("div", { className: "loop-server-form" },
        editingServer ? h("p", { className: "loop-muted" }, t("changeServerHelp")) : null,
        h("label", { htmlFor: "loop-dsh-server" }, t("server")),
        h("input", { id: "loop-dsh-server", value: serverUrl, type: "url", placeholder: "https://loop.pingcap.cn", disabled: busy || pendingLogin,
          onChange: (event: { target: { value: string } }) => setServerUrl(event.target.value),
          onKeyDown: (event: { key: string; preventDefault(): void }) => {
            if (event.key === "Enter" && view && !busy && !pendingLogin && serverUrl.trim()) {
              event.preventDefault();
              login();
            }
          }, style: fieldStyle }),
        h("div", { className: "loop-actions" },
          h("button", { type: "button", className: "loop-button primary", disabled: !view || busy || pendingLogin || !serverUrl.trim(), onClick: login }, t(editingServer ? "serverChanged" : "login")),
          editingServer ? h("button", { type: "button", className: "loop-button", disabled: busy || pendingLogin, onClick: () => { leaveServerEditor(); setServerUrl(status?.config.loopServerUrl || ""); } }, t("back")) : null),
        h(AccessTokenForm, { t, open: tokenOpen, onOpenChange: setTokenOpen, onEdit: () => setError(""),
          disabled: !view || busy || !serverUrl.trim(), submit: (accessToken) => void run(async () => {
            try {
              const next = await call<ConnectionView>("login-with-token", { serverUrl, accessToken });
              setView(next);
              if (next.login.phase === "connected") {
                invalidateCatalogCaches();
                leaveServerEditor();
              }
            } catch { throw new Error("tokenLoginFailed"); }
          }) })) : null,
      !showServerForm && !pendingLogin ? h("div", { className: "loop-actions" },
        connected && workspaceUrl ? h("a", { href: workspaceUrl, target: "_blank", rel: "noopener noreferrer", className: "loop-button" }, t("openWorkspace")) : null,
        !connected && !status?.daemonUpgradeRequired ? h("button", { type: "button", className: "loop-button primary", disabled: busy,
          onClick: () => void run(async () => { invalidateCatalogCaches(); setView(await call<ConnectionView>("connect")); }) }, t("reconnect")) : null) : null,
      pendingLogin ? h("div", { className: "loop-actions" },
        phase === "authorizing" && authorizeUrl ? h("a", {
          href: authorizeUrl, target: "_blank", rel: "noopener noreferrer", className: "loop-button primary",
        }, t("continue")) : null,
        h("button", { type: "button", className: "loop-button", disabled: cancelling, onClick: () => void cancelLogin() }, t("cancel"))) : null,
      visibleError ? h("p", { role: "alert", className: "loop-error" }, visibleError) : null,
      status?.daemonUpgradeRequired ? h("div", { className: "loop-warning" }, h("p", null, t("upgradeHelp")),
        h("button", { type: "button", className: "loop-button primary", disabled: busy || pendingLogin,
          onClick: () => void run(async () => { setView(await call<ConnectionView>("upgrade-daemon")); }) }, t("upgrade"))) : null),
    binding ? h("section", { className: "loop-card", "aria-label": t("syncTitle") },
      h("h3", null, t("syncTitle")), h("p", { className: "loop-muted" }, t("syncHelp")),
      connected && !status?.syncError && delivery.label === "deliveryClear" ? h("p", { className: "loop-muted" }, t("healthySync")) : null,
      status?.syncError ? h("p", { role: "alert", className: "loop-warning" }, status.syncError) : null,
      status?.daemonRunning && delivery.label !== "deliveryClear" ? h("div", { className: delivery.alert ? "loop-warning" : "loop-muted", role: delivery.alert ? "alert" : "status" },
        h("p", null, t(delivery.label).replace("{pending}", String(delivery.pending)).replace("{failed}", String(delivery.failed))),
        delivery.reason ? h("p", null, t(delivery.reason)) : null) : null,
      !connected ? h("p", { className: "loop-muted" }, t("inactive")) : null,
      h("details", { onToggle: (event: { currentTarget: { open: boolean } }) => setPrivacyOpen(event.currentTarget.open) },
        h("summary", null, t("managePrivacy"), localOnlyCount ? ` · ${localOnlyCount} ${t("localOnlyMode")}` : ""),
        privacyOpen ? h(LocalSessionsPanel, { t, call }) : null)) : null,
    binding && !pendingLogin ? h("section", { className: "loop-management", "aria-label": t("connectionOptions") },
      h("h3", null, t("connectionOptions")),
      disconnecting ? h("div", { className: "loop-warning" }, h("strong", null, t("confirmDisconnect")), h("p", null, t("disconnectHelp")),
        h("div", { className: "loop-actions" },
          h("button", { type: "button", className: "loop-button danger", disabled: busy, onClick: () => void run(async () => { invalidateCatalogCaches(); setView(await call<ConnectionView>("disconnect")); setDisconnecting(false); leaveServerEditor(); }) }, t("disconnect")),
          h("button", { type: "button", className: "loop-button", disabled: busy, onClick: () => setDisconnecting(false) }, t("keepConnection")))) :
        h("div", { className: "loop-actions" },
          h("button", { type: "button", className: "loop-button", disabled: busy || editingServer, onClick: () => setEditingServer(true) }, t("changeServer")),
          h("button", { type: "button", className: "loop-button danger", disabled: busy, onClick: () => setDisconnecting(true) }, t("disconnect")))) : null);

}

function LoopIcon({ page, size = 16 }: { page: LoopPage; size?: number }) {
  return h("svg", { width: size, height: size, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 1.6, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": true }, h("path", { d: page.icon }));
}

type PageAccessProps = PanelProps & { serverUrl: string; grantId?: string; supported?: boolean; url?: string; title: string };

function LoopAuthenticatedPage({ serverUrl, grantId, supported, url, title, t, call }: PageAccessProps): ReactNode {
  const [state, setState] = useState<"checking" | "ready" | "signin">("checking");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const requireSignIn = useCallback(() => setState("signin"), []);
  const [bridgeReady, setBridgeReady] = useState(false);
  const bridge = useRef<HTMLIFrameElement>(null);
  useEffect(() => {
    if (!grantId) return;
    const abort = new AbortController();
    const origin = new URL(serverUrl).origin;
    let nonce: string | undefined;
    const timer = setTimeout(() => setState("signin"), 15000);
    const receive = async (event: MessageEvent) => {
      const message = event.data;
      if (event.source !== bridge.current?.contentWindow || event.origin !== origin ||
          message?.channel !== "loop.external-page-session.v1") return;
      if (message.type === "ready" && typeof message.nonce === "string" && !nonce) {
        nonce = message.nonce;
        try {
          const session = await call<object>("page-session", { serverUrl, grantId }, abort.signal);
          if (!abort.signal.aborted) bridge.current?.contentWindow?.postMessage({
            ...session, channel: message.channel, nonce, type: "establish",
          }, origin);
        } catch { if (!abort.signal.aborted) setState("signin"); }
      } else if (nonce && message.type === "result" && message.nonce === nonce) {
        clearTimeout(timer);
        setState(message.ok === true ? "ready" : "signin");
      }
    };
    window.addEventListener("message", receive);
    // Mount the document only after its ready listener is installed.
    setBridgeReady(true);
    return () => { abort.abort(); clearTimeout(timer); window.removeEventListener("message", receive); };
  }, [serverUrl, grantId, call]);

  if (state === "ready") return url ? h(LoopPageFrame, { url, serverUrl, title, t, onSignInRequired: requireSignIn }) : null;
  if (!grantId || state === "signin") return h("div", { className: "loop-page-notice" },
    h("p", null, t(supported === false ? "pageUnsupported" : "pageAuthorization")),
    h("button", { className: "loop-button", type: "button", disabled: busy, onClick: async () => {
      setBusy(true); setError("");
      try { await openBrowserAfter(async () => (await call<{ authorizeUrl: string }>("login", { serverUrl })).authorizeUrl); }
      catch (failure) { setError(String(failure)); }
      finally { setBusy(false); }
    } }, t("login")), error ? h("p", { role: "alert" }, error) : null);
  return h("div", null, url ? h("p", { role: "status" }, t("pageLoading")) : null,
    bridgeReady ? h("iframe", { ref: bridge, hidden: true, title: "Loop session", referrerPolicy: "no-referrer",
      src: serverUrl.replace(/\/+$/, "") + "/external-page-session.html" }) : null);
}

export function LoopPageFrame({ url, serverUrl, title, t, onSignInRequired }: { onSignInRequired?(): void; url: string; serverUrl: string; title: string; t: PanelProps["t"] }): ReactNode {
  const [loaded, setLoaded] = useState(false);
  const [slow, setSlow] = useState(false);
  const frame = useRef<HTMLIFrameElement>(null);
  const [nonce] = useState(() => crypto.randomUUID());
  useEffect(() => {
    setLoaded(false); setSlow(false);
    if (!url) return;
    const timer = setTimeout(() => setSlow(true), 15000);
    const origin = new URL(url).origin;
    const path = new URL(url).pathname;
    const initialize = () => frame.current?.contentWindow?.postMessage({ channel: "loop.global-page.v2", type: "init", nonce, revision: "dsh-panels-v1", path, locale: t("workspace") === zh.workspace ? "zh-CN" : "en" }, origin);
    const receive = (event: MessageEvent) => {
      if (event.source !== frame.current?.contentWindow || event.origin !== origin) return;
      if (event.data?.channel === "loop.external-page-session.v1" && event.data.type === "ready") {
        onSignInRequired?.();
        return;
      }
      if (event.data?.channel !== "loop.global-page.v2") return;
      if (event.data.type === "ready") initialize();
    };
    window.addEventListener("message", receive);
    // The iframe may finish its initial load before its React bridge is mounted;
    // both the native ready message and load event use the same presentation handshake.
    const iframe = frame.current;
    iframe?.addEventListener("load", initialize);
    return () => { clearTimeout(timer); window.removeEventListener("message", receive); iframe?.removeEventListener("load", initialize); };
  }, [url, nonce, t, onSignInRequired]);
  return h("div", { style: { display: "flex", flexDirection: "column", height: "100%", minHeight: 0, flex: 1 } },
    !loaded ? h("p", { role: "status", className: "loop-page-notice" }, t(slow ? "pageSlow" : "pageLoading")) : null,
    h("iframe", { ref: frame, title, src: url, name: loopPageFrameName(serverUrl),
      style: { flex: 1, width: "100%", minHeight: 0, border: 0 },
      allow: "clipboard-read; clipboard-write; fullscreen; autoplay; picture-in-picture; web-share",
      onLoad: () => setLoaded(true), onError: () => { setLoaded(false); setSlow(true); } }));
}

function usePanelConnection(call: Call) {
  const [view, setView] = useState<ConnectionView>();
  const [error, setError] = useState("");
  useEffect(() => {
    const abort = new AbortController(); let pending = false;
    const refresh = async () => {
      if (pending) return; pending = true;
      try { const next = await call<ConnectionView>("status", {}, abort.signal); if (!abort.signal.aborted) { setView(next); setError(""); } }
      catch (failure) { if (!abort.signal.aborted) setError(failure instanceof Error ? failure.message : String(failure)); }
      finally { pending = false; }
    };
    void refresh(); const timer = setInterval(() => void refresh(), 5000);
    return () => { abort.abort(); clearInterval(timer); };
  }, [call]);
  return { view, error, binding: !error && connectionPresentation(view).connected ? view?.status.config.binding : undefined };
}

function LoopBusinessPage({ t, call, page, layout }: PanelProps & { page: LoopPage; layout: ClientContext["layout"] }) {
  const [generation, setGeneration] = useState(0);
  const title = t("workspace") === zh.workspace ? page.zh : page.en;
  const { view, error, binding } = usePanelConnection(call);
  const url = binding ? loopPageUrl(binding, page) : undefined;
  return h("section", { className: "loop-page", "aria-label": `Loop · ${title}` },
    h("style", null, loopUiStyles),
    h("header", null, h("div", { className: "loop-page-title" }, h(LoopIcon, { page }), h("strong", null, title), h("span", { className: "loop-muted" }, "Loop")),
      h("div", { className: "loop-actions" },
        url ? h("button", { type: "button", className: "loop-button", onClick: () => setGeneration(value => value + 1) }, t("reload")) : null,
        h("button", { type: "button", className: "loop-button", onClick: () => layout.selectPanel(null) }, t("returnChat")))),
    error ? h("p", { role: "alert", className: "loop-page-notice loop-error" }, error) : null,
    !view ? h("p", { role: "status", className: "loop-page-notice" }, t("loading")) : !url ? h("div", { style: { overflow: "auto" } }, h(LoopPanel, { t, call, pageEntry: true })) : null,
    url ? h(LoopAuthenticatedPage, { key: `${url}:${view?.status.config.connectionGeneration}:${generation}`, call, supported: view?.status.config.oauth?.pageSessionSupported, grantId: view?.status.config.oauth?.pageUserId ? view.status.config.oauth.grantId : undefined, url, serverUrl: binding!.serverUrl, title: `Loop · ${title}`, t }) : null);

}

function LoopMoreItems({ t, layout, onDismiss }: { t: PanelProps["t"]; layout: ClientContext["layout"]; onDismiss(): void }) {
  const { activePanelId } = useSyncExternalStore(layout.panelInfo.subscribe, layout.panelInfo.getSnapshot);
  return h("div", { role: "group", "aria-label": "Loop" }, h("style", null, loopUiStyles),
    ...loopPages.slice(1).map(page => h("button", { key: page.id, type: "button", role: "menuitem", className: "loop-more-item",
      "aria-current": activePanelId === loopPanelId(page) ? "page" : undefined,
      onClick: () => { onDismiss(); layout.selectPanel(loopPanelId(page)); } }, h(LoopIcon, { page }), t("workspace") === zh.workspace ? page.zh : page.en)));
}

/** DSH's public file-resource grammar preserves a rooted Markdown link after the session ID. */
export function loopReferenceAddress(address: string): { dshSessionId: string; path: string } | undefined {
  const match = /^dsh-resource:\/\/file\/session\/([^/?#]+)\/(\/mentions\/[^?#]+)$/.exec(address);
  if (!match) return;
  try {
    const dshSessionId = decodeURIComponent(match[1]!);
    const path = match[2]!.split("/").map(decodeURIComponent).join("/");
    if (!dshSessionId || /[/\\\u0000-\u001f]/.test(dshSessionId) || /[\\\u0000-\u001f]/.test(path)) return;
    return { dshSessionId, path };
  } catch { return; }
}


interface ReferencePanelProps extends PanelProps {
  useTabInfo(): { tab: { navigation: { address: string }; signal: AbortSignal } };
}

export function loopReferencePageAddress(address: string): { url: string; serverUrl: string } | undefined {
  const prefix = "dsh-resource://loop/reference/";
  if (!address.startsWith(prefix)) return;
  try {
    const url = decodeURIComponent(address.slice(prefix.length));
    const parsed = parseLoopReferenceUrl(url);
    if (parsed) return { url, serverUrl: parsed.serverUrl };
  } catch { /* Malformed resource addresses are not claimed. */ }
}

function LoopReferencePanel({ t, call, useTabInfo }: ReferencePanelProps): ReactNode {
  const { tab } = useTabInfo();
  const connection = usePanelConnection(call);
  const [error, setError] = useState("");
  const [generation, setGeneration] = useState(0);
  const [destination, setDestination] = useState<{ url: string; serverUrl: string }>();
  useEffect(() => {
    setDestination(undefined); setError(""); setGeneration(0);
    if (!connection.binding) return;
    const lifetime = new AbortController();
    const signal = AbortSignal.any([tab.signal, lifetime.signal]);
    void (async () => {
      const direct = loopReferencePageAddress(tab.navigation.address);
      if (direct) { setDestination(direct); return; }
      const reference = loopReferenceAddress(tab.navigation.address);
      if (!reference) throw new Error(t("resourceUnavailable"));
      const origin = await call<{ serverUrl: string; workspaceId: string }>("session-resource-origin", { dshSessionId: reference.dshSessionId }, signal);
      if (!signal.aborted) setDestination({ url: loopReferenceUrl(origin, reference.path), serverUrl: origin.serverUrl });
    })().catch(failure => { if (!signal.aborted) setError(failure instanceof Error ? failure.message : String(failure)); });
    return () => lifetime.abort();
  }, [tab.navigation.address, tab.signal, call, t, connection.binding?.serverUrl, connection.binding?.ownerMemberId, connection.binding?.workspaceId]);
  if (connection.view && !connection.binding) return h(LoopPanel, { t, call, pageEntry: true });
  if (destination && connection.binding) {
    return h("section", { className: "loop-page", "aria-label": "Loop" },
      h("style", null, loopUiStyles),
      h("header", null,
        h("div", { className: "loop-page-title" }, h("strong", null, "Loop")),
        h("div", { className: "loop-actions" },
          h("button", { type: "button", className: "loop-button", onClick: () => setGeneration(value => value + 1) }, t("reload")))),
      h(LoopAuthenticatedPage, { key: `${destination.url}:${connection.view?.status.config.connectionGeneration}:${generation}`, ...destination, supported: destination.serverUrl === connection.binding.serverUrl ? connection.view?.status.config.oauth?.pageSessionSupported : undefined, grantId: destination.serverUrl === connection.binding.serverUrl && connection.view?.status.config.oauth?.pageUserId ? connection.view.status.config.oauth.grantId : undefined, call, title: "Loop", t }));
  }
  const failure = error || connection.error;
  return h("p", { role: failure ? "alert" : "status", style: { padding: 16, overflowWrap: "anywhere" } }, failure ? `${t("resourceUnavailable")} ${failure}` : t("openingResource"));
}

interface CatalogCandidate { name: string; value: string; description?: string; hint?: string }
interface CatalogSource {
  trigger: "@" | "/";
  name: string;
  order: number;
  warm?: (session: { sessionId: string }) => void;
  candidates(session: { sessionId: string }, request: { query: string; quoted?: boolean; drilled?: boolean; signal: AbortSignal }): Promise<CatalogCandidate[]>;
  onPick(pick: { candidate: CatalogCandidate; session: { sessionId: string } }): { insert: { source: string; ref: string; label: string; appearance: "session" | "skill"; clipboardText: string } };
  codec: { clipboardText(ref: string): string; serialize(ref: string, signal: AbortSignal): Promise<string> };
}

const catalogCacheInvalidators = new Set<() => void>();
export function invalidateCatalogCaches(): void {
  for (const clear of catalogCacheInvalidators) clear();
}

function sameCatalogIdentity(a: CatalogIdentity, b: CatalogIdentity): boolean {
  return a.serverUrl === b.serverUrl && a.workspaceId === b.workspaceId && a.agentId === b.agentId;
}

function mergeCatalogEntries(...lists: Array<readonly CatalogEntry[]>): CatalogEntry[] {
  const seen = new Set<string>();
  const merged: CatalogEntry[] = [];
  for (const list of lists) {
    for (const entry of list) {
      if (seen.has(entry.id)) continue;
      seen.add(entry.id);
      merged.push(entry);
    }
  }
  return merged;
}

const CATALOG_FRESH_TTL_MS = 60_000;
const CATALOG_MAX_PAGES = 3;

function waitWithSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      value => { signal.removeEventListener("abort", onAbort); resolve(value); },
      error => { signal.removeEventListener("abort", onAbort); reject(error); },
    );
  });
}

/** Public composer references carry stable IDs; each occurrence is independent,
 * so mentioning several Agents never overwrites an earlier selection. */
export function createCatalogSource(kind: "agents" | "knowledge", call: Call): CatalogSource & { dispose(): void } {
  const source = kind === "agents" ? "Loop Agents" : "Loop Knowledge";
  const trigger = kind === "agents" ? "@" : "/";
  let snapshot: { identity: CatalogIdentity; entries: CatalogEntry[]; hasMore: boolean; nextCursor?: string; fetchedAt: number } | undefined;
  let warmPromise: Promise<void> | undefined;
  const clearCache = () => { snapshot = undefined; };
  catalogCacheInvalidators.add(clearCache);

  const formatCandidates = (identity: CatalogIdentity, entries: readonly CatalogEntry[], hasMore: boolean): CatalogCandidate[] => {
    const items = entries.map(entry => ({
      name: `Loop · ${entry.name}`,
      description: entry.description,
      hint: entry.id,
      value: JSON.stringify({ kind, identity, entry }),
    }));
    if (hasMore && items.length) items[items.length - 1]!.hint = "More matches: type a more specific name / 继续输入名称可查找更多结果";
    return items;
  };

  const isFresh = () => Boolean(snapshot && Date.now() - snapshot.fetchedAt < CATALOG_FRESH_TTL_MS);

  const drainWarmPages = async (initial?: CatalogPage): Promise<void> => {
    const first = initial ?? await call<CatalogPage>("catalog", { kind, query: "" });
    let entries = first.entries;
    let hasMore = first.hasMore;
    let cursor = first.nextCursor;
    let pages = 1;
    // Drain sparse multi-page knowledge catalogs so subsequent `/` keystrokes filter locally in <1ms.
    while (kind === "knowledge" && hasMore && cursor && pages < CATALOG_MAX_PAGES) {
      const next = await call<CatalogPage>("catalog", { kind, query: "", cursor });
      if (!sameCatalogIdentity(first.identity, next.identity)) break;
      entries = mergeCatalogEntries(entries, next.entries);
      hasMore = next.hasMore;
      cursor = next.nextCursor;
      pages++;
    }
    snapshot = { identity: first.identity, entries, hasMore, nextCursor: cursor, fetchedAt: Date.now() };
  };

  const startWarm = (initial?: CatalogPage) => {
    if (warmPromise) return;
    warmPromise = drainWarmPages(initial).catch(() => {}).finally(() => { warmPromise = undefined; });
  };

  const fetchQueryPages = async (query: string, signal: AbortSignal): Promise<{ identity: CatalogIdentity; entries: CatalogEntry[]; hasMore: boolean }> => {
    const first = await call<CatalogPage>("catalog", { kind, query }, signal);
    if (snapshot && !sameCatalogIdentity(snapshot.identity, first.identity)) snapshot = undefined;
    let entries = first.entries;
    let hasMore = first.hasMore;
    let cursor = first.nextCursor;
    let pages = 1;
    while (hasMore && cursor && pages < CATALOG_MAX_PAGES) {
      const next = await call<CatalogPage>("catalog", { kind, query, cursor }, signal);
      if (!sameCatalogIdentity(first.identity, next.identity)) break;
      entries = mergeCatalogEntries(entries, next.entries);
      hasMore = next.hasMore;
      cursor = next.nextCursor;
      pages++;
    }
    return { identity: first.identity, entries, hasMore };
  };

  return {
    trigger, name: source, order: 26,
    dispose() {
      catalogCacheInvalidators.delete(clearCache);
      snapshot = undefined;
    },
    warm() {
      if (isFresh() && (!snapshot!.hasMore || kind === "agents")) return;
      startWarm();
    },
    async candidates(_session, request) {
      if (request.quoted) return [];
      const { effectiveQuery, isDisplayedPrefixOnly } = parseCatalogQuery(request.query);
      if (warmPromise && !snapshot) {
        await waitWithSignal(warmPromise, request.signal);
      }
      if (effectiveQuery === "") {
        if (snapshot) {
          if (!isFresh()) startWarm();
          return formatCandidates(snapshot.identity, snapshot.entries, snapshot.hasMore);
        }
        const page = await call<CatalogPage>("catalog", { kind, query: "" }, request.signal);
        request.signal.throwIfAborted();
        snapshot = { identity: page.identity, entries: page.entries, hasMore: page.hasMore, nextCursor: page.nextCursor, fetchedAt: Date.now() };
        if (kind === "knowledge" && page.hasMore && page.nextCursor) startWarm(page);
        return formatCandidates(page.identity, page.entries, page.hasMore);
      }

      if (snapshot && !snapshot.hasMore) {
        if (!isFresh()) startWarm();
        const matched = rankCatalogEntries(snapshot.entries, effectiveQuery);
        if (matched.length > 0) return formatCandidates(snapshot.identity, matched, false);
        if (isDisplayedPrefixOnly) return formatCandidates(snapshot.identity, snapshot.entries, false);
        return [];
      }

      const primary = await fetchQueryPages(effectiveQuery, request.signal);
      request.signal.throwIfAborted();
      const cachedEntries = snapshot && sameCatalogIdentity(snapshot.identity, primary.identity) ? snapshot.entries : [];
      let pool = mergeCatalogEntries(primary.entries, cachedEntries);
      let matched = rankCatalogEntries(pool, effectiveQuery);
      let hasMore = primary.hasMore;

      if (matched.length === 0) {
        const subterm = fallbackServerSubterm(effectiveQuery);
        if (subterm) {
          const sub = await fetchQueryPages(subterm, request.signal);
          request.signal.throwIfAborted();
          if (sameCatalogIdentity(primary.identity, sub.identity)) {
            pool = mergeCatalogEntries(pool, sub.entries);
            matched = rankCatalogEntries(pool, effectiveQuery);
            hasMore = sub.hasMore;
          }
        }
      }

      if (matched.length === 0) {
        if (isDisplayedPrefixOnly) {
          if (snapshot && sameCatalogIdentity(snapshot.identity, primary.identity)) {
            if (!isFresh()) startWarm();
            return formatCandidates(snapshot.identity, snapshot.entries, snapshot.hasMore);
          }
          const base = await call<CatalogPage>("catalog", { kind, query: "" }, request.signal);
          request.signal.throwIfAborted();
          snapshot = { identity: base.identity, entries: base.entries, hasMore: base.hasMore, nextCursor: base.nextCursor, fetchedAt: Date.now() };
          if (kind === "knowledge" && base.hasMore && base.nextCursor) startWarm(base);
          return formatCandidates(base.identity, base.entries, base.hasMore);
        }
        const foldedQuery = effectiveQuery.toLowerCase();
        if (
          primary.entries.length > 0 &&
          primary.entries.length <= 5 &&
          primary.entries.every(entry => !entry.description?.toLowerCase().includes(foldedQuery))
        ) {
          return formatCandidates(primary.identity, primary.entries, primary.hasMore);
        }
        return [];
      }

      return formatCandidates(primary.identity, matched, hasMore);
    },
    onPick({ candidate }) {
      return { insert: { source, ref: candidate.value, label: candidate.name,
        appearance: kind === "agents" ? "session" : "skill", clipboardText: `${trigger}${candidate.name}` } };
    },
    codec: {
      clipboardText: ref => `${trigger}Loop · ${(JSON.parse(ref) as CatalogReference).entry.name}`,
      serialize: (ref, signal) => call<string>("catalog-reference", { reference: JSON.parse(ref) }, signal),
    },
  };
}

export const inject = ["slots", "locale", "connection", "sidebarRightTabs", "sidebarRight", "inputTriggers", "layout", "uiConversation"];
export function apply(ctx: ClientContext): void {
  const namespace = "loopDsh.connection";
  ctx.effect(() => ctx.locale.register(namespace, { en, zh }), "loop-dsh: dictionaries");
  const t = ctx.locale.bind(namespace);
  ctx.effect(() => ctx.uiConversation.userText.register(loopReferenceRule), "loop-dsh: readable sent references");
  ctx.slots.inject("conversation.user.text.node", () => ctx.slots.register({
    name: "conversation.user.text.node", key: loopReferenceRule.id, priority: 100,
    inject: (sessionId: string) => ({ openReference: (url: string) => {
      if (url.startsWith("/mentions/")) ctx.sidebarRight.openResource(`dsh-resource://file/session/${encodeURIComponent(sessionId)}/${url.split("/").map(encodeURIComponent).join("/")}`);
      else if (parseLoopReferenceUrl(url)) ctx.sidebarRight.openResource(`dsh-resource://loop/reference/${encodeURIComponent(url)}`, { kind: "loop-reference" });
    } }),
  }, LoopReferenceChip));
  const call: Call = async <T>(endpoint: string, payload: object = {}, signal?: AbortSignal) => {
    const result = await ctx.connection.rpc.call("/loop-dsh", endpoint, payload, signal);
    if (!result.ok) throw new Error(result.error.message);
    return result.value as T;
  };
  ctx.effect(() => ctx.on?.("connection/reset", invalidateCatalogCaches), "loop-dsh: reset catalog caches");
  for (const kind of ["agents", "knowledge"] as const) {
    ctx.effect(() => {
      const source = createCatalogSource(kind, call);
      const unregister = ctx.inputTriggers.registerSource(source);
      return () => { unregister(); source.dispose(); };
    }, `loop-dsh: ${kind} input source`);
  }
  ctx.slots.inject("settings.section", () => ctx.slots.register({
    name: "settings.section", id: "loop-dsh", order: 35, label: () => t("title"),
    locale: namespace, inject: () => ({ call }),
  }, LoopPanel));
  ctx.slots.inject("conversation.input.left", () => ctx.slots.register({
    name: "conversation.input.left", id: "@pingkai/loop-dsh/sync", order: -5,
    label: () => t("syncSwitchLabel"), locale: namespace, inject: () => ({ call }),
  }, ComposerSyncSwitch));
  for (const page of loopPages) {
    ctx.slots.inject("main", () => ctx.slots.register({
      name: "main", key: loopPanelId(page), locale: namespace,
      inject: () => ({ call, page, layout: ctx.layout }),
    }, LoopBusinessPage));
  }
  const tasks = loopPages[0];
  ctx.slots.inject("sidebar.panellist", () => ctx.slots.register({
    name: "sidebar.panellist", id: loopPanelId(tasks), order: 35,
    label: () => t("workspace") === zh.workspace ? tasks.zh : tasks.en,
  }, ({ size }: { size: number }) => h(LoopIcon, { page: tasks, size })));
  ctx.slots.inject("sidebar.panellist.actions", () => ctx.slots.register({
    name: "sidebar.panellist.actions", id: "@pingkai/loop-dsh/more", order: -10, locale: namespace,
    inject: () => ({ layout: ctx.layout }),
  }, LoopMoreItems));
  ctx.effect(() => () => {
    const active = ctx.layout.panelInfo.getSnapshot().activePanelId;
    if (loopPages.some(page => loopPanelId(page) === active)) ctx.layout.selectPanel(null);
  }, "loop-dsh: leave disposed panel");
  const referenceType = "@pingkai/loop-dsh/reference";
  ctx.effect(() => ctx.sidebarRightTabs.register({
    id: referenceType, kind: "loop-reference", patterns: ["dsh-resource://file/session/*//mentions/**", "dsh-resource://loop/reference/**"],
    canOpen: (address: string) => Boolean(loopReferenceAddress(address) || loopReferencePageAddress(address)), title: () => "Loop",
  }), "loop-dsh: resource references");
  ctx.slots.inject("sidebar.right.pane.tab", () => ctx.slots.register({
    name: "sidebar.right.pane.tab", key: referenceType, locale: namespace, inject: () => ({ call }),
  }, LoopReferencePanel));
}

export default { inject, apply };
