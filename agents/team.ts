import { guardRepeatedReads } from './repeatedReads.js';
import { guardTurnBudget } from './turnBudget.js';
import { diagnosticProvider } from './responseDiagnostics.js';
import { budgetedProvider } from './budget.js';
import { Agent, Runner, type AgentOutputType, type Tool } from '@openai/agents';
import type { AppConfig } from '../config/env.js';
import type { ToolEvidence } from '../tools/filesystem.js';
import { Logger } from '../utils/logger.js';
import type { DevelopmentContext, DevelopmentTeam } from '../workflows/developFeature.js';
import { createArchitect } from './architect.js';
import { createProgrammer } from './programmer.js';
import { createReviewer } from './reviewer.js';

export function createOpenAITeam(options: {
  config: AppConfig; logger: Logger; readTools: Tool[]; writeTools: Tool[];
  architectTools?: Tool[]; programmerUnityTools: Tool[]; reviewerUnityTools: Tool[];
  evidence: ToolEvidence[]; signal?: AbortSignal;
  runner?: Runner; direct?: boolean;
}): DevelopmentTeam {
  const { config, logger } = options;
  let activeAgent = '';
  const limit = Math.min(config.maxRunTokens || Infinity,options.direct ? config.maxDirectTokens || Infinity : Infinity);
  const provider = budgetedProvider(limit,diagnosticProvider(config.apiKey),usage=>logger.emit('model_usage','Model usage received.',{
    agent:activeAgent,inputTokens:usage.inputTokens,outputTokens:usage.outputTokens,totalTokens:usage.totalTokens,
  }),()=>logger.emit('model_request','Model request started.',{agent:activeAgent}));
  const runner = options.runner ?? new Runner({ modelProvider:provider, tracingDisabled: true, traceIncludeSensitiveData: false, toolExecution: { maxFunctionToolConcurrency: 1 } });
  const started = new Map<string, number>();
  let lastTool = '';
  runner.on('agent_tool_start', (_context, agent, tool, details) => {
    started.set('callId' in details.toolCall ? details.toolCall.callId : tool.name, performance.now());
    lastTool = tool.name;
    logger.emit('tool_start', 'Tool started.', { agent: agent.name, tool: tool.name });
  });
  runner.on('agent_tool_end', (_context, agent, tool, result, details) => {
    const id = 'callId' in details.toolCall ? details.toolCall.callId : tool.name;
    const time = started.get(id);
    started.delete(id);
    logger.emit('tool_end', 'Tool call returned; consult evidence for operation success.', {
      agent: agent.name, tool: tool.name, responseBytes:Buffer.byteLength(typeof result==='string'?result:JSON.stringify(result) ?? ''), durationMs: Math.round(performance.now() - (time ?? performance.now())),
    });
  });
  const programmerTools = guardRepeatedReads([...options.readTools, ...options.writeTools, ...options.programmerUnityTools]);
  const architectBudget = guardTurnBudget([...options.readTools,...options.architectTools ?? []]);
  const programmerBudget = guardTurnBudget(programmerTools.tools);
  const reviewerBudget = guardTurnBudget([...options.readTools, ...options.reviewerUnityTools]);
  const architect = createArchitect(config.models.architect, architectBudget.tools);
  const programmer = createProgrammer(config.models.programmer, programmerBudget.tools);
  const reviewer = createReviewer(config.models.reviewer, reviewerBudget.tools);

  for (const agent of [architect, programmer, reviewer]) agent.modelSettings.maxTokens = config.maxModelOutputTokens;

  for (const agent of [architect, programmer, reviewer]) logger.emit('capabilities', agent.tools.map(t => t.name).join(', '), {agent:agent.name});
  async function invoke<T extends AgentOutputType>(agent: Agent<unknown, T>, context: DevelopmentContext, maxTurns: number, budget: ReturnType<typeof guardTurnBudget>): Promise<unknown> {
    activeAgent = agent.name;
    lastTool = '';
    budget.reset(maxTurns);
    const start = performance.now();
    logger.emit('agent_start', 'Agent started.', { agent: agent.name, maxTurns });
    try {
      const result = await runner.run(agent, JSON.stringify({ ...context, history: context.history.slice(-2), toolEvidence: options.evidence.slice(-40).map(e => ({...e, detail:e.detail.slice(0,700)})) }), { maxTurns, signal: options.signal, callModelInputFilter: budget.filter });
      if (result.interruptions.length) throw new Error('Unexpected pending SDK approvals; operation stopped safely.');
      logger.emit('agent_end', 'Agent completed.', {
        agent: agent.name, durationMs: Math.round(performance.now() - start),
        inputTokens: result.runContext.usage.inputTokens, outputTokens: result.runContext.usage.outputTokens,
        totalTokens: result.runContext.usage.totalTokens,
      });
      return result.finalOutput;
    } catch (error) {
      logger.emit('agent_error', 'Agent did not complete.', { ...logger.captureError(error,agent.tools.map(t=>t.name),
        { agent:agent.name, maxTurns, modelTurns:budget.requests, ...(lastTool && {lastTool}) }), durationMs: Math.round(performance.now() - start) });
      throw error;
    }
  }
  return {
    architect: context => invoke(architect, context, config.maxTurns.architect, architectBudget),
    programmer: context => { programmerTools.reset(); return invoke(programmer, context, context.direct ? Math.min(config.maxDirectTurns,config.maxTurns.programmer) : config.maxTurns.programmer, programmerBudget); },
    reviewer: context => invoke(reviewer, context, config.maxTurns.reviewer, reviewerBudget),
  };
}
