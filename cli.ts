import { setDefaultOpenAIKey, setTracingDisabled } from '@openai/agents';
import { loadConfig } from './config/env.js';
import { createOpenAITeam } from './agents/team.js';
import { createFilesystemTools, ProjectFilesystem, type ToolEvidence } from './tools/filesystem.js';
import { UnityConnection } from './tools/unity.js';
import { terminalApproval } from './utils/approval.js';
import { Logger, redact } from './utils/logger.js';
import { Mutex } from './utils/mutex.js';
import { acquireProjectLease } from './utils/projectLease.js';
import { developFeature } from './workflows/developFeature.js';

export function parseArgs(args: string[]) {
  const task: string[] = [];
  let planningOnly = false;
  let help = false;
  let literal = false;
  for (const arg of args) {
    if (arg === '--' && !literal) { literal = true; continue; }
    if (!literal && arg === '--plan') planningOnly = true;
    else if (!literal && ['--help', '-h'].includes(arg)) help = true;
    else if (!literal && arg.startsWith('--')) throw new Error('Unknown option. Use --help for usage.');
    else task.push(arg);
  }
  const text = task.join(' ').trim() || 'Design and create a new scene with a difficult platforming section';
  if (text.length > 20000) throw new Error('Task exceeds the 20,000 character limit.');
  return { task: text, planningOnly, help };
}

export async function main(args = process.argv.slice(2)): Promise<void> {
  let logger = new Logger();
  let unity: UnityConnection | undefined;
  let release: (() => Promise<void>) | undefined;
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.once('SIGINT', cancel);
  process.once('SIGTERM', cancel);
  const start = performance.now();
  try {
    let cli;
    let config;
    try {
      cli = parseArgs(args);
      if (cli.help) {
        console.log('Usage: npm start -- [--plan] ["Your Unity feature"]\n--plan: inspect and propose only; no Unity connection or project writes.\nNormal runs use paid OpenAI calls. Tests and type checks are offline.');
        return;
      }
      config = loadConfig();
    } catch (error) {
      // These errors are deliberately authored without configuration values.
      console.error(error instanceof Error ? error.message : 'Invalid configuration.');
      process.exitCode = 1;
      return;
    }
    logger = new Logger(undefined, [config.apiKey]);
    setTracingDisabled(true);
    setDefaultOpenAIKey(config.apiKey);
    const planningOnly = cli.planningOnly || !config.unityProjectPath;
    logger.emit('mode', planningOnly ? 'Planning-only mode: no project modifications.' : 'Development mode: human approval required for changes.');
    const approve = terminalApproval([config.apiKey], controller.signal);
    const mutex = new Mutex();
    const evidence: ToolEvidence[] = [];
    const onEvidence = (event: ToolEvidence) => {
      evidence.push(event);
      if (event.outcome === 'failed') logger.emit('tool_failure', 'Tool operation failed or was denied.', { tool: event.tool });
    };
    if (config.unityProjectPath) release = await acquireProjectLease(config.unityProjectPath);
    const filesystem = config.unityProjectPath ? await ProjectFilesystem.create(config.unityProjectPath, { approve, mutex, onEvidence, readOnly: planningOnly }) : undefined;
    const files = filesystem ? createFilesystemTools(filesystem, !planningOnly) : { read: [], write: [] };
    unity = await UnityConnection.connect({ url: config.unityMcpUrl, filesystem, planningOnly, approve, mutex, logger, onEvidence, signal: controller.signal });
    const team = createOpenAITeam({
      config, logger, readTools: files.read, writeTools: files.write,
      programmerUnityTools: unity?.toolsFor('programmer') ?? [], reviewerUnityTools: unity?.toolsFor('reviewer') ?? [],
      evidence, signal: controller.signal,
    });
    const result = await developFeature(cli.task, team, { maxFixRounds: config.maxDevIterations, planningOnly, logger });
    console.log(redact(JSON.stringify(result, null, 2), [config.apiKey]));
    if (result.status === 'needs_attention') process.exitCode = 2;
  } catch (error) {
    logger.error(error);
    process.exitCode = controller.signal.aborted ? 130 : 1;
  } finally {
    try { await unity?.close(); } finally {
      try { await release?.(); } catch { logger.emit('error', 'Project lock cleanup failed; manual recovery may be needed.'); process.exitCode = 1; }
      process.removeListener('SIGINT', cancel);
      process.removeListener('SIGTERM', cancel);
      logger.emit('duration', 'Execution finished.', { durationMs: Math.round(performance.now() - start) });
    }
  }
}
