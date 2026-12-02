import { guardRepeatedReads } from './repeatedReads.js';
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
  runner?: Runner;
}): DevelopmentTeam {
  const { config, logger } = options;
  const runner = options.runner ?? new Runner({ modelProvider: config.maxRunTokens ? budgetedProvider(config.maxRunTokens) : undefined, tracingDisabled: true, traceIncludeSensitiveData: false, toolExecution: { maxFunctionToolConcurrency: 1 } });
  const started = new Map<string, number>();
  runner.on('agent_tool_start', (_context, agent, tool, details) => {
    started.set('callId' in details.toolCall ? details.toolCall.callId : tool.name, performance.now());
    logger.emit('tool_start', 'Tool started.', { agent: agent.name, tool: tool.name });
  });
  runner.on('agent_tool_end', (_context, agent, tool, _result, details) => {
    const id = 'callId' in details.toolCall ? details.toolCall.callId : tool.name;
    const time = started.get(id);
    started.delete(id);
    logger.emit('tool_end', 'Tool call returned; consult evidence for operation success.', {
      agent: agent.name, tool: tool.name, durationMs: Math.round(performance.now() - (time ?? performance.now())),
    });
  });
  const programmerTools = guardRepeatedReads([...options.readTools, ...options.writeTools, ...options.programmerUnityTools]);
  const architect = createArchitect(config.models.architect, [...options.readTools,...options.architectTools ?? []]);
  const programmer = createProgrammer(config.models.programmer, programmerTools.tools);
  const reviewer = createReviewer(config.models.reviewer, [...options.readTools, ...options.reviewerUnityTools]);

  for (const agent of [architect, programmer, reviewer]) logger.emit('capabilities', agent.tools.map(t => t.name).join(', '), {agent:agent.name});
  async function invoke<T extends AgentOutputType>(agent: Agent<unknown, T>, context: DevelopmentContext, maxTurns: number): Promise<unknown> {
    const start = performance.now();
    logger.emit('agent_start', 'Agent started.', { agent: agent.name, maxTurns });
    try {
      const result = await runner.run(agent, JSON.stringify({ ...context, history: context.history.slice(-2), toolEvidence: options.evidence.slice(-40).map(e => ({...e, detail:e.detail.slice(0,700)})) }), { maxTurns, signal: options.signal });
      if (result.interruptions.length) throw new Error('Unexpected pending SDK approvals; operation stopped safely.');
      logger.emit('agent_end', 'Agent completed.', {
        agent: agent.name, durationMs: Math.round(performance.now() - start),
        inputTokens: result.runContext.usage.inputTokens, outputTokens: result.runContext.usage.outputTokens,
        totalTokens: result.runContext.usage.totalTokens,
      });
      return result.finalOutput;
    } catch (error) {
      logger.emit('agent_error', 'Agent did not complete.', { agent: agent.name, durationMs: Math.round(performance.now() - start) });
      throw error;
    }
  }
  return {
    architect: context => invoke(architect, context, config.maxTurns.architect),
    programmer: context => { programmerTools.reset(); return invoke(programmer, context, config.maxTurns.programmer); },
    reviewer: context => invoke(reviewer, context, config.maxTurns.reviewer),
  };
}
