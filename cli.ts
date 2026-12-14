import { executeDirect } from './workflows/direct.js';
import { startMonitor } from './gui/server.js';
import { promptTask, runSession, type SessionArgs } from './utils/interactiveSession.js';
import type { EventSink } from './utils/logger.js';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile, lstat } from 'node:fs/promises';
import { setDefaultOpenAIKey, setTracingDisabled } from '@openai/agents';
import { loadConfig } from './config/env.js';
import { teamToolsets } from './agents/toolsets.js';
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
  let mode: 'inspection' | 'planning' | 'development' | 'direct' | undefined;
  let verbose = false;
  let help = false;
  let literal = false;
  for (const arg of args) {
    if (arg === '--' && !literal) { literal = true; continue; }
    if (!literal && arg === '--plan') mode = 'planning';
    else if (!literal && arg === '--inspect') mode = 'inspection';
    else if (!literal && arg === '--direct') mode = 'direct';
    else if (!literal && arg === '--develop') mode = 'development';
    else if (!literal && arg === '--verbose') verbose = true;
    else if (!literal && ['--help', '-h'].includes(arg)) help = true;
    else if (!literal && arg.startsWith('--')) throw new Error('Unknown option. Use --help for usage.');
    else task.push(arg);
  }
  const text = task.join(' ').trim();
  if (text.length > 20000) throw new Error('Task exceeds the 20,000 character limit.');
  return { task: text, mode, verbose, help };
}

async function runTask(cli: SessionArgs, signal: AbortSignal, observe: EventSink, cancel: () => void): Promise<number> {
  let stage = 'startup';
  let logger = new Logger(undefined, [], observe);
  let unity: UnityConnection | undefined;
  let release: (() => Promise<void>) | undefined;
  let exitCode = 0;
  const start = performance.now();
  logger.emit('run_start', 'Starting task.');
  try {
    let config;
    try { config = loadConfig(); }
    catch (error) {
      // Configuration errors are authored without sensitive values.
      console.error(error instanceof Error ? error.message : 'Invalid configuration.');
      return 1;
    }
    logger = new Logger(undefined, [config.apiKey], observe);
    setTracingDisabled(true);
    setDefaultOpenAIKey(config.apiKey);
    const mode = cli.mode ?? (config.unityProjectPath ? 'development' : 'planning');
    const planningOnly = mode !== 'development' && mode !== 'direct';
    const inspection = mode === 'inspection';
    logger.emit('mode', planningOnly ? mode + ' mode (read only).' : mode + ' mode: human approval required for changes.');
    const prompt = terminalApproval([config.apiKey], signal, cancel);
    const approve: typeof prompt = request => { logger.emit('approval',request.operation,{target:request.target}); return prompt(request); };
    const mutex = new Mutex();
    const evidence: ToolEvidence[] = [];
    const onEvidence = (event: ToolEvidence) => {
      evidence.push(event);
      logger.emit(event.outcome === 'failed' && /^(TOO_LARGE|ENOENT):/.test(event.detail) ? 'recoverable' : 'operation', event.outcome === 'failed' ? event.detail : event.snapshot ? 'Observed in Editor' : 'Succeeded', { tool: event.tool, target: event.target });
    };
    stage = 'acquire project lock';
    if (config.unityProjectPath) release = await acquireProjectLease(config.unityProjectPath);
    stage = 'initialize project filesystem';
    const filesystem = config.unityProjectPath ? await ProjectFilesystem.create(config.unityProjectPath, { approve, mutex, onEvidence, readOnly: planningOnly }) : undefined;
    const files = filesystem ? createFilesystemTools(filesystem, !planningOnly) : { read: [], write: [] };
    stage = 'connect Unity MCP';
    unity = await UnityConnection.connect({ url: config.unityMcpUrl, filesystem, planningOnly: mode === 'planning', approve, mutex, logger, onEvidence, signal });
    const toolsets = teamToolsets(files,unity,inspection);
    const { programmerUnityTools, readTools } = toolsets;
    logger.emit('tools', (planningOnly ? [...readTools,...toolsets.architectTools] : [...files.read, ...files.write, ...programmerUnityTools]).map(tool => tool.name).join(', ') || 'No project tools available.');
    stage = 'configure agents';
    const team = createOpenAITeam({
      config, logger, direct:mode==='direct', ...toolsets,
      evidence, signal,
    });
    stage = 'run workflow';
    if (mode === 'direct' && !config.unityProjectPath) {
      logger.emit('blocked','Set UNITY_PROJECT_PATH to enable direct execution.');
      exitCode = 2;
    } else {
      const runWorkflow = async () => mode === 'direct' ? await executeDirect(cli.task, team, evidence, unity?.currentState.bind(unity)) : await developFeature(cli.task, team, {
        maxFixRounds: config.maxDevIterations, planningOnly, inspection, logger,
        approvePlan: async plan => {
          if (!files.write.length && !programmerUnityTools.length) return false;
          return approve({ operation: 'Approve implementation plan', target: plan.summary, details: 'Individual changes will each require approval.' });
        },
        unavailable: !planningOnly && !files.write.length && !programmerUnityTools.length ? 'Set UNITY_PROJECT_PATH to enable development tools.' : undefined,
        inspectEditor: unity?.currentState.bind(unity),
        progress: () => ({
          changes: evidence.filter(e => e.mutation && e.outcome === 'succeeded').map(e => e.tool + ' ' + e.target),
          mutations: evidence.filter(e => e.mutation && e.outcome === 'succeeded').length,
          blockers: evidence.filter(e => e.outcome === 'failed' && !/^(TOO_LARGE|ENOENT):/.test(e.detail)).map(e => e.tool + ': ' + e.detail),
        }),
      });
      const result = await runWorkflow().catch(async error=>{
        const diagnostic = logger.diagnostics.at(-1) ?? logger.captureError(error, [], { stage });
        return {status:'needs_attention',reason:diagnostic.hint ?? 'Agent execution failed.',task:cli.task,
          editorState:await unity?.currentState().catch(()=>undefined)};
      });
      stage = 'save run report';
      const runId = randomUUID();
      await mkdir('runs', { recursive: true, mode: 0o700 });
      if (!(await lstat('runs')).isDirectory()) throw new Error('Unsafe report directory.');
      const report = { runId, mode, durationMs: Math.round(performance.now() - start), totalTokens: logger.totalTokens, modelRequests:logger.modelRequests, toolResponseBytes:logger.toolResponseBytes, diagnostics:logger.diagnostics, result,
        operations: evidence.map(({ detail, ...fields }) => ({ ...fields, reason: fields.outcome === 'failed' ? detail : undefined })) };
      const json = JSON.stringify(report, (_key, value) => typeof value === 'string' ? redact(value, [config.apiKey]) : value, 2);
      const file = 'runs/' + runId + '.json';
      await writeFile(file, json, { flag: 'wx', mode: 0o600 });
      logger.emit('result', [result.status, result.reason, 'Report: ' + file].filter(Boolean).join(' — '), { totalTokens: logger.totalTokens });
      if (cli.verbose) console.log(json);
      if (result.status === 'needs_attention' || result.status === 'partial_implementation' || result.status === 'blocked') exitCode = 2;
    }
  } catch (error) {
    logger.error(error, stage);
    exitCode = signal.aborted ? 130 : 1;
  } finally {
    try { await unity?.close(); }
    catch (error) { logger.error(error, 'close Unity MCP'); exitCode = 1; }
    try { await release?.(); }
    catch { logger.emit('error', 'Project lock cleanup failed; manual recovery may be needed.'); exitCode = 1; }
    logger.emit('duration', 'Execution finished.', { durationMs: Math.round(performance.now() - start) });
  }
  return signal.aborted ? 130 : exitCode;
}

export async function main(args = process.argv.slice(2)): Promise<void> {
  let cli: SessionArgs;
  try {
    cli = parseArgs(args);
    if (cli.help) {
      console.log('Usage: npm start -- [--inspect|--plan|--develop|--direct] [--verbose] ["Your Unity feature"]\nWithout a task argument, prompts repeat after each run; enter q at the mode prompt or press Ctrl+C to exit.\n--plan: inspect and propose only; no Unity connection or project writes.\nNormal runs use paid OpenAI calls. Tests and type checks are offline.');
      return;
    }
    if (!cli.task && (!process.stdin.isTTY || !process.stdout.isTTY))
      throw new Error('Provide a task argument or run npm start in an interactive terminal.');
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Invalid arguments.');
    process.exitCode = 1;
    return;
  }
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.once('SIGINT', cancel);
  process.once('SIGTERM', cancel);
  let monitor: ReturnType<typeof startMonitor> | undefined;
  try {
    monitor = startMonitor();
    const observe = monitor.observe;
    process.exitCode = await runSession(cli, {
      signal: controller.signal,
      prompt: mode => promptTask(mode, controller.signal, cancel),
      run: selection => runTask(selection, controller.signal, observe, cancel),
    });
  } catch (error) {
    if (!controller.signal.aborted) new Logger().error(error, 'interactive session');
    process.exitCode = controller.signal.aborted ? 130 : 1;
  } finally {
    monitor?.close();
    process.removeListener('SIGINT', cancel);
    process.removeListener('SIGTERM', cancel);
  }
}
