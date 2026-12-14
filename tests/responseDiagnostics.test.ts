import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Agent, Runner } from '@openai/agents';
import { diagnosticProvider, responseDiagnostic } from '../agents/responseDiagnostics.js';
import { budgetedProvider } from '../agents/budget.js';
import { errorDiagnostic, Logger } from '../utils/logger.js';
import { executeDirect } from '../workflows/direct.js';

test('real SDK preserves incomplete response reason, request ID and usage without response content', async () => {
  let fetches = 0, tokens = 0;
  const provider = budgetedProvider(10, diagnosticProvider('offline', async () => {
    fetches++;
    return Response.json({ id: 'resp_offline', status: 'incomplete', output: [], incomplete_details: { reason: 'max_output_tokens' },
      usage: { input_tokens: 7, output_tokens: 5, total_tokens: 12 }, input: 'private prompt', secret: 'private body',
    }, { headers: { 'x-request-id': 'req_offline' } });
  }), usage => { tokens += usage.totalTokens; });
  const runner = new Runner({ tracingDisabled: true, modelProvider: provider });
  const agent = new Agent({ name: 'Offline', model: 'offline' });
  let caught: unknown;
  try { await runner.run(agent, 'private task'); } catch (error) { caught = error; }
  const diagnostic = errorDiagnostic(caught);
  assert.equal(diagnostic.kind, 'ModelBehaviorError');
  assert.equal(diagnostic.incompleteReason, 'max_output_tokens');
  assert.equal(diagnostic.requestId, 'req_offline');
  assert.equal(diagnostic.outputItems, 0);
  assert.match(String(diagnostic.hint), /output-token/);
  assert.equal(tokens, 12);
  assert.equal(fetches, 1);
  await assert.rejects(runner.run(agent, 'Retry'), /budget reached/);
  assert.equal(fetches, 1, 'An unsuccessful response must still consume its reported budget');
  assert.doesNotMatch(JSON.stringify(diagnostic), /private/);

  const result = await executeDirect('Task', { programmer: async () => { throw caught; }, architect: async () => {}, reviewer: async () => {} }, []);
  assert.equal(result.failure?.incompleteReason, 'max_output_tokens');
  assert.match(result.reason, /output-token/);
});

test('metadata extraction handles absent usage and filters arbitrary incomplete reasons', () => {
  const data = responseDiagnostic({ status: 'incomplete', incomplete_details: { reason: 'private output' }, output: ['private'], usage: { total_tokens: NaN } }, 'unsafe request id');
  assert.deepEqual(data, { responseStatus: 'incomplete', incompleteReason: 'unknown', outputItems: 1 });
  assert.deepEqual(responseDiagnostic({ status: 'completed', output: ['private'] }, null), {});
  const filtered = errorDiagnostic(Object.assign(new Error('private request body'), { name: 'ModelBehaviorError', ...responseDiagnostic({ status: 'incomplete', incomplete_details: { reason: 'content_filter' } }, null) }));
  assert.match(String(filtered.hint), /content filter/);
  assert.doesNotMatch(JSON.stringify(filtered), /private/);
});

test('local SDK and network errors always produce persisted diagnostics without raw messages', () => {
  const logger = new Logger(() => {});
  const maxTurns = Object.assign(new Error('private serialized state'), { name: 'MaxTurnsExceededError', state: { private: 'request' } });
  const summary = logger.captureError(maxTurns, [], { agent: 'Game Architect', maxTurns: 15, modelTurns: 15, lastTool: 'inspect_component' });
  assert.equal(logger.diagnostics[0]?.kind, 'MaxTurnsExceededError');
  assert.equal(summary.lastTool, 'inspect_component');
  assert.match(String(summary.hint), /model-turn/);
  const network = logger.captureError(Object.assign(new Error('private headers'), { name: 'APIConnectionError', cause: { code: 'ECONNRESET' } }), []);
  assert.match(String(network.hint), /connection/);
  logger.captureError(new TypeError('private request object'), []);
  assert.equal(logger.diagnostics.length, 3);
  assert.doesNotMatch(JSON.stringify(logger.diagnostics), /private|headers|serialized state/);
});
