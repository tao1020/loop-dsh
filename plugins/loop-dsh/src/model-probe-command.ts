import type { DshPluginContext } from './index.js';
import { runModelProbe, type ModelProbeReport } from './model-probe.js';

type Probe = typeof runModelProbe;
type Invocation = { agent: Parameters<Probe>[1]; rawInput: string; signal: AbortSignal };
type Result = { kind: 'success' | 'error'; text: string };
type Commands = { register(def: {
  name: string; description: string; recordInput: boolean; input: { hint: string };
  handler: (invocation: Invocation) => Result;
}): () => void };

function summary(report?: ModelProbeReport): string {
  if (!report) return '0/30';
  return [`${report.completed}/30`, ...report.groups.map(g => {
    const gateway = report.samples.filter(s => s.toolCount === g.toolCount && s.status === 'gateway-504').length;
    return `${g.toolCount} 个工具：成功 ${g.successes}/${g.attempts}，超时 ${g.timeouts}（其中 504：${gateway}），首字中位数 ${g.medianFirstTextMs == null ? '—' : `${g.medianFirstTextMs} ms`}`;
  })].join('\n');
}

/** Only an explicit human command may spend the probe budget. Keep at most one result. */
export function registerModelProbe(ctx: DshPluginContext, probe: Probe = runModelProbe): () => void {
  const commands = ctx.get?.('commands') as Commands | undefined;
  if (!commands?.register) return () => {};
  type Job = { owner: string; controller?: AbortController; report?: ModelProbeReport; state: string };
  let latest: Job | undefined;
  const unregister = commands.register({
    name: 'loop-model-probe', recordInput: false, input: { hint: 'run | status | stop' },
    description: 'Loop 工具数量对照实验（run 将发起最多 30 次模型请求，可能计费）',
    handler({ agent, rawInput, signal }) {
      const action = rawInput.trim();
      if (action === 'status' || action === 'stop') {
        if (!latest || latest.owner !== agent.session.id) return { kind: 'error', text: '本会话没有实验记录。' };
        if (action === 'stop' && latest.controller) {
          latest.state = '正在停止';
          latest.controller.abort();
        }
        return { kind: 'success', text: `${latest.state}\n${summary(latest.report)}` };
      }
      if (action !== 'run') return { kind: 'success', text: '选择 Loop 模型后输入 /loop-model-probe run。将发送固定短提示和 0、10、全部可用工具的定义，每组 10 次，最多 30 次，可能计费。不发送会话历史，不执行工具。用 status 查看，stop 停止。' };
      if (signal.aborted || latest?.controller) return { kind: 'error', text: '命令已取消或已有实验运行中。' };
      const controller = new AbortController();
      const job: Job = { owner: agent.session.id, controller, state: '运行中' };
      latest = job;
      void probe(ctx, agent, controller.signal, report => { job.report = report; })
        .then(report => {
          job.report = report;
          if (report.stoppedReason === 'tools-changed') job.state = '工具列表已变化，请稳定后重跑';
          else if (report.stoppedReason === 'model-changed') job.state = '模型已变化，实验停止';
          else if (report.stoppedReason === 'session-closed') job.state = '会话已关闭';
          else if (report.stoppedReason) job.state = '请求被拒绝，请检查模型配置和权限';
          else if (report.cancelled || controller.signal.aborted) job.state = '已停止';
          else job.state = report.completed === 30 ? '已完成' : '未完成';
        }, () => {
          job.state = controller.signal.aborted ? '已停止' : '实验失败，请检查 Loop 模型选择、连接及可用工具数量';
        }).finally(() => { job.controller = undefined; });
      return { kind: 'success', text: '已启动，最多 30 次请求。/loop-model-probe status 查看进度，/loop-model-probe stop 停止。' };
    },
  });
  const off = ctx.on?.('agent/disposed', ({ agent }: Pick<Invocation, 'agent'>) => {
    if (latest?.owner === agent.session.id) latest.controller?.abort();
  });
  return () => { latest?.controller?.abort(); off?.(); unregister(); };
}
