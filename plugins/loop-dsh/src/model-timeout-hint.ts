import type { DshPluginContext } from "./index.js";
import type { DshSession } from "./runtime-bridge.js";

interface Failure {
  code: string;
  status?: number;
  message: string;
}

function isTimeout(error: Failure): boolean {
  return error.status === 408 || error.status === 504 ||
    /timeout|timed out|ETIMEDOUT|超时|\b504\b/i.test(`${error.code} ${error.message}`);
}

export function installModelTimeoutHint(ctx: DshPluginContext): void {
  if (!ctx.on || !ctx.emit) return;
  // The retry middleware can consume request-error. Capture the selected route
  // before dispatch and count only failed turns with a settled model attempt.
  type Route = { provider: string; model: string; turn: number };
  const streaks = new WeakMap<DshSession, Route & { warned: boolean }>();
  const active = new WeakMap<DshSession, Route & { attempted: boolean }>();
  ctx.on("agent/pre-step", ({ agent, turn, modelSelection }, next) => {
    const session = agent.session;
    const { provider, model } = modelSelection ?? {};
    if (model && (provider?.startsWith("loop-model-") || /^loop-[a-f0-9]{24}$/.test(provider))) {
      active.set(session, { provider, model, turn, attempted: false });
    } else {
      active.delete(session);
      streaks.delete(session);
    }
    return next();
  }, { global: true });

  ctx.on("session/event", (session: DshSession, event) => {
    if (event.type === "assistant/attempt") {
      const route = active.get(session);
      if (route && route.turn === event.data.turn) route.attempted = true;
      return;
    }
    if (event.type === "assistant/message") {
      active.delete(session);
      streaks.delete(session);
      return;
    }
    if (event.type !== "turn/end") return;
    const { turn, reason } = event.data;
    const attempt = active.get(session);
    active.delete(session);
    if (!attempt?.attempted || attempt.turn !== turn || reason.kind !== "error" || !isTimeout(reason.error)) {
      streaks.delete(session);
      return;
    }
    const previous = streaks.get(session);
    const consecutive = previous?.provider === attempt.provider && previous.model === attempt.model && previous.turn + 1 === turn;
    streaks.set(session, { ...attempt, warned: consecutive });
    if (consecutive && !previous.warned) {
      ctx.emit?.("api-session/error", session.id, "当前 Loop 模型已连续两次超时。请在模型选择器中手动切换到备用模型，再决定是否重试。");
    }
  }, { global: true });
}
