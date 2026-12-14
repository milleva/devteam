import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Runner, Usage, tool, type Model, type ModelRequest } from '@openai/agents';
import { z } from 'zod';
import { createOpenAITeam } from '../agents/team.js';
import { loadConfig } from '../config/env.js';
import { developFeature } from '../workflows/developFeature.js';
import { Logger, type ActivityEvent } from '../utils/logger.js';

// Real SDK parsing and lifecycle; the local model never creates an API client.
test('all three roles run with real SDK parsing, tools and logging using an offline model', async () => {
  const events: ActivityEvent[] = [];
  const requests: ModelRequest[] = [];
  let toolInvocations = 0;
  const inspect = tool({
    name: 'inspect_fixture', description: 'Read an offline fixture.', parameters: z.object({}),
    execute: async () => { toolInvocations++; return { ok: true, files: [] }; },
  });
  const model: Model = {
    async getResponse(request) {
      requests.push(request);
      if (requests.length === 1) return {
        usage: new Usage({ inputTokens: 10, outputTokens: 5, totalTokens: 15 }),
        output: [{ type: 'function_call', name: 'inspect_fixture', callId: 'offline-call', arguments: '{}' }],
      };
      const instructions = request.systemInstructions ?? '';
      const result = instructions.includes('lead architect') ? {
        summary: 'Plan', requirements: ['Jump'], implementationPlan: ['Add jump'], acceptanceCriteria: ['Player jumps'], constraints: [],
      } : instructions.includes('senior Unity 2D programmer') ? {
        summary: 'Proposal', completedChanges: [], modifiedFiles: [], proposedChanges: ['Add jump'], tests: [], limitations: ['Planning only'],
      } : {
        approved: false, summary: 'Requires implementation', issues: [],
        acceptanceResults: [{ criterion: 'Player jumps', status: 'unverified', evidence: 'Planning only' }],
        tests: [{ name: 'Unity runtime', status: 'not_run', evidence: 'No Unity session' }],
      };
      return {
        usage: new Usage({ inputTokens: 10, outputTokens: 5, totalTokens: 15 }),
        output: [{ type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: JSON.stringify(result) }] }],
      };
    },
    async *getStreamedResponse() { throw new Error('No streaming in this offline fixture'); },
  };
  const runner = new Runner({ tracingDisabled: true, toolExecution: { maxFunctionToolConcurrency: 1 }, modelProvider: { getModel: () => model } });
  const logger = new Logger(event => events.push(event));
  const team = createOpenAITeam({
    config: loadConfig({ OPENAI_API_KEY: 'offline-placeholder', GPT_MODEL: 'offline-model' }),
    logger, readTools: [inspect], writeTools: [], programmerUnityTools: [], reviewerUnityTools: [], evidence: [], runner,
  });
  const result = await developFeature('Design jumping', team, { maxFixRounds: 3, planningOnly: true, logger });
  assert.equal(result.status, 'planning_only');
  assert.equal(toolInvocations, 1);
  assert.equal(requests.length, 4);
  assert.ok(requests.every(request => request.tracing === false));
  assert.ok(requests.every(request => request.modelSettings.maxTokens === 8192));
  assert.equal(events.filter(event => event.type === 'agent_start').length, 3);
  assert.equal(events.filter(event => event.type === 'agent_end').length, 3);
  assert.ok(events.some(event => event.type === 'tool_start'));
  assert.ok(events.some(event => event.type === 'tool_end'));
  assert.ok(events.some(event => event.data?.totalTokens === 30));
});

test('each stage reserves its last configured turn for a report and resets between rounds', async () => {
  let current = '', call = 0, invocations = 0;
  const requests: ModelRequest[] = [];
  const inspect = tool({ name: 'inspect_fixture', description: 'Read fixture', parameters: z.object({}), execute: async () => { invocations++; return { value: 1 }; } });
  const model: Model = {
    async getResponse(request) {
      const stage = request.systemInstructions?.includes('lead architect') ? 'architect' : 'programmer';
      if (stage !== current || call === 3) { current = stage; call = 0; }
      call++; requests.push(request);
      if (call < 3) {
        assert.ok(request.tools.some(t => t.name === 'inspect_fixture'));
        return { usage: new Usage({ totalTokens: 1 }), output: [{ type: 'function_call', name: 'inspect_fixture', callId: stage + requests.length, arguments: '{}' }] };
      }
      assert.deepEqual(request.tools, [], 'No mutation or inspection tool is exposed on the final turn');
      assert.match(request.systemInstructions ?? '', /final allowed model request/);
      const value = stage === 'architect' ? { summary: 'Plan', requirements: ['Fit'], implementationPlan: ['Batch'], acceptanceCriteria: ['Fits'], constraints: [] }
        : { summary: 'Partial', completedChanges: [], proposedChanges: ['Pending edit'], modifiedFiles: [], tests: [], limitations: ['Budget reached'] };
      return { usage: new Usage({ totalTokens: 1 }), output: [{ type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: JSON.stringify(value) }] }] };
    },
    async *getStreamedResponse() { throw new Error('Unused'); },
  };
  const runner = new Runner({ tracingDisabled: true, modelProvider: { getModel: () => model } });
  const team = createOpenAITeam({ config: loadConfig({ OPENAI_API_KEY: 'offline', GPT_MODEL: 'offline', MAX_ARCHITECT_TURNS: '3', MAX_PROGRAMMER_TURNS: '3' }),
    logger: new Logger(() => {}), readTools: [inspect], writeTools: [], architectTools: [], programmerUnityTools: [], reviewerUnityTools: [], evidence: [], runner });
  const context = { task: 'Fit', planningOnly: false, fixRound: 0, history: [] };
  await team.architect(context);
  await team.programmer({ ...context, direct: true });
  await team.programmer({ ...context, fixRound: 1 });
  assert.equal(requests.length, 9); assert.equal(invocations, 6);
});

test('budget is shared across roles and stops before another model call', async () => {
  const {budgetedProvider}=await import('../agents/budget.js');
  let requests=0;
  const provider=budgetedProvider(10,{getModel:()=>({
    async getResponse(){requests++;return {usage:new Usage({totalTokens:12}),output:[]};},
    async *getStreamedResponse(){throw new Error('unused');},
  })});
  const request = {} as ModelRequest;
  await (await provider.getModel('architect')).getResponse(request);
  await assert.rejects((await provider.getModel('programmer')).getResponse(request), /budget reached/);
  assert.equal(requests,1);
});

test('model request attempts, actual tokens and tool bytes reach the monitor without content', async () => {
  const {budgetedProvider}=await import('../agents/budget.js');
  const {createAgentStatus}=await import('../gui/status.js');
  const monitor=createAgentStatus(), agent='Unity Programmer';
  const logger=new Logger(()=>{},[],monitor.observe);
  const provider=budgetedProvider(12,{getModel:()=>({
    async getResponse(){return {usage:new Usage({inputTokens:9,outputTokens:3,totalTokens:12}),output:[]};},
    async *getStreamedResponse(){throw new Error('unused');},
  })},usage=>logger.emit('model_usage','',{agent,...usage}),()=>logger.emit('model_request','',{agent}));
  const model=await provider.getModel('offline');
  await model.getResponse({} as ModelRequest);
  await assert.rejects(model.getResponse({} as ModelRequest));
  logger.emit('tool_end','',{agent,responseBytes:81});
  logger.emit('agent_end','',{agent,totalTokens:12});
  assert.equal(logger.totalTokens,12);
  assert.deepEqual(monitor.snapshot()[1],{name:agent,running:false,requests:1,tokens:12,toolBytes:81});
});
