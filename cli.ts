import { executeDirect } from './workflows/direct.js';
import { startMonitor } from './gui/server.js';
import { createInterface } from 'node:readline/promises';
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

export async function main(args = process.argv.slice(2)): Promise<void> {
  let stage = 'startup';
  let logger = new Logger();
  let monitor: ReturnType<typeof startMonitor> | undefined;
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
        console.log('Usage: npm start -- [--inspect|--plan|--develop|--direct] [--verbose] ["Your Unity feature"]\n--plan: inspect and propose only; no Unity connection or project writes.\nNormal runs use paid OpenAI calls. Tests and type checks are offline.');
        return;
      }
      monitor = startMonitor();
      if (!cli.task) {
        if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error('Provide a task argument or run npm start in an interactive terminal.');
        const terminal = createInterface({ input: process.stdin, output: process.stdout });
        try {
          while (!cli.mode) {
            const answer = (await terminal.question('Mode [1 inspection, 2 planning, 3 development, 4 direct]: ', { signal: controller.signal })).trim().toLowerCase();
            if (['1', 'inspection'].includes(answer)) cli.mode = 'inspection';
            if (['2', 'planning'].includes(answer)) cli.mode = 'planning';
            if (['4', 'direct'].includes(answer)) cli.mode = 'direct';
            if (['3', 'development'].includes(answer)) cli.mode = 'development';
          }
          cli.task = (await terminal.question('Task: ', { signal: controller.signal })).trim();
          if (!cli.task || cli.task.length > 20000) throw new Error('Provide a task of 1–20,000 characters.');
        } finally { terminal.close(); }
      }
      config = loadConfig();
    } catch (error) {
      // These errors are deliberately authored without configuration values.
      console.error(error instanceof Error ? error.message : 'Invalid configuration.');
      process.exitCode = 1;
      return;
    }
    logger = new Logger(undefined, [config.apiKey], monitor.observe);
    setTracingDisabled(true);
    setDefaultOpenAIKey(config.apiKey);
    const mode = cli.mode ?? (config.unityProjectPath ? 'development' : 'planning');
    const planningOnly = mode !== 'development' && mode !== 'direct';
    const inspection = mode === 'inspection';
    logger.emit('mode', planningOnly ? mode + ' mode (read only).' : mode + ' mode: human approval required for changes.');
    const prompt = terminalApproval([config.apiKey], controller.signal);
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
    unity = await UnityConnection.connect({ url: config.unityMcpUrl, filesystem, planningOnly: mode === 'planning', approve, mutex, logger, onEvidence, signal: controller.signal });
    const toolsets = teamToolsets(files,unity,inspection);
    const { programmerUnityTools, readTools } = toolsets;
    logger.emit('tools', (planningOnly ? [...readTools,...toolsets.architectTools] : [...files.read, ...files.write, ...programmerUnityTools]).map(tool => tool.name).join(', ') || 'No project tools available.');
    stage = 'configure agents';
    const team = createOpenAITeam({
      config, logger, direct:mode==='direct', ...toolsets,
      evidence, signal: controller.signal,
    });
    stage = 'run workflow';
    if (mode === 'direct' && !config.unityProjectPath) {
      logger.emit('blocked','Set UNITY_PROJECT_PATH to enable direct execution.');
      process.exitCode = 2;
      return;
    }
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
    if (result.status === 'needs_attention' || result.status === 'partial_implementation' || result.status === 'blocked') process.exitCode = 2;
  } catch (error) {
    logger.error(error, stage);
    process.exitCode = controller.signal.aborted ? 130 : 1;
  } finally {
    monitor?.close();
    try { await unity?.close(); } finally {
      try { await release?.(); } catch { logger.emit('error', 'Project lock cleanup failed; manual recovery may be needed.'); process.exitCode = 1; }
      process.removeListener('SIGINT', cancel);
      process.removeListener('SIGTERM', cancel);
      logger.emit('duration', 'Execution finished.', { durationMs: Math.round(performance.now() - start) });
    }
  }
}
