import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAgentStatus } from '../gui/status.js';

test('monitor projects only agent names and current run state across retries and failures', () => {
  const status = createAgentStatus();
  const agent = 'Unity Programmer';
  const event = (type: string) => status.observe({ timestamp: '', type, message: 'private task', data: { agent } });
  assert.equal(status.snapshot().length, 3);
  assert.ok(status.snapshot().every(row => !row.running));
  for (const completion of ['agent_error', 'agent_end']) {
    event('agent_start');
    event('tool_end');
    assert.deepEqual(status.snapshot().filter(row => row.running), [{ name: agent, running: true }]);
    event(completion);
    assert.ok(status.snapshot().every(row => !row.running));
  }
});

test('a new task resets monitor activity and metrics without restarting the monitor', () => {
  const status = createAgentStatus();
  const agent = 'Game Architect';
  status.observe({ timestamp: '', type: 'agent_start', message: '', data: { agent } });
  status.observe({ timestamp: '', type: 'model_usage', message: '', data: { agent, totalTokens: 123 } });
  assert.equal(status.snapshot()[0]?.running, true);
  status.observe({ timestamp: '', type: 'run_start', message: '' });
  assert.ok(status.snapshot().every(row => !row.running));
  assert.ok(status.snapshot().every(row => !('tokens' in row)));
});
