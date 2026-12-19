import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { registerModelProbe } from '../src/model-probe-command.js';
import type { DshAgentHandle } from '../src/runtime-bridge.js';

test('command reports rotating samples from the host without exposing provider output', async () => {
  let handler: (args: unknown) => {text: string};
  const agent = { session: { id: 'session' }, model: { current: () => ({ provider: `loop-model-${'a'.repeat(24)}`, model: 'flash' }) } } as unknown as DshAgentHandle;
  const services: Record<string, unknown> = {
    commands: { register(def: {handler: typeof handler}) { handler = def.handler; return () => {}; } },
    tools: { getAll: () => Array.from({length: 15}, (_, i) => ({name: `t${i}`, description: '', parameters: {}})) },
    llm: { async *stream({tools}: {tools: unknown[]}) {
      if (tools.length === 10) throw Object.assign(new Error('private'), {status: 504});
      yield {type: 'text-delta', text: 'private'};
      yield {type: 'finish', reason: {kind: 'stop'}};
    } },
  };
  const dispose = registerModelProbe({ get: key => services[key], agents: {get: () => agent} });
  const call = (rawInput: string) => handler({rawInput, agent, signal: new AbortController().signal}).text;
  call('run');
  await setImmediate();
  const text = call('status');
  assert.match(text, /已完成\n30\/30/);
  assert.match(text, /10 个工具：成功 0\/10，超时 10（其中 504：10）/);
  assert.match(text, /15 个工具：成功 10\/10/);
  assert.doesNotMatch(text, /private/);
  dispose();
});

test('probe requires run, is single-flight, and limits results and cancellation to the owner', async () => {
  let handler: (args: unknown) => {kind: string; text: string};
  let removed = false;
  const signals: AbortSignal[] = [];
  const dispose = registerModelProbe({
    get: () => ({ register(def: {handler: typeof handler}) {
      handler = def.handler;
      return () => { removed = true; };
    } }),
  }, async (_ctx, _agent, signal) => {
    signals.push(signal);
    await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    throw new Error('private details');
  });
  const call = (rawInput: string, id = 'a') => handler({ rawInput, agent: {session: {id}}, signal: new AbortController().signal });
  assert.match(call('').text, /30/);
  call('run extra');
  assert.equal(signals.length, 0);
  assert.equal(call(' run').kind, 'success');
  assert.equal(call('run').kind, 'error');
  assert.equal(call('stop', 'b').kind, 'error');
  assert.equal(call('status', 'b').kind, 'error');
  assert.equal(signals[0].aborted, false);
  call('stop');
  assert.ok(signals[0].aborted);
  await setImmediate();
  assert.match(call('status').text, /^已停止/);
  assert.doesNotMatch(call('status').text, /private/);
  call('run');
  dispose();
  assert.ok(signals[1].aborted && removed);
});
