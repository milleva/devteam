import { createInterface } from 'node:readline/promises';

export type Mode = 'inspection' | 'planning' | 'development' | 'direct';
export interface TaskSelection { mode: Mode; task: string }
export interface SessionArgs { mode?: Mode; task: string; verbose: boolean; help: boolean }

/** Close the selection reader before running a task so approvals own stdin. */
export async function promptTask(initialMode: Mode | undefined, signal: AbortSignal, cancel: () => void,
  streams: { input: NodeJS.ReadableStream; output: NodeJS.WritableStream } = { input: process.stdin, output: process.stdout },
): Promise<TaskSelection | undefined> {
  const terminal = createInterface(streams);
  const closed = new AbortController();
  terminal.once('close', () => closed.abort());
  terminal.once('SIGINT', cancel);
  const promptSignal = AbortSignal.any([signal, closed.signal]);
  try {
    let mode = initialMode;
    const modes: Record<string, Mode> = { '1': 'inspection', inspection: 'inspection', '2': 'planning', planning: 'planning',
      '3': 'development', development: 'development', '4': 'direct', direct: 'direct' };
    while (!mode) {
      const answer = (await terminal.question('Mode [1 inspection, 2 planning, 3 development, 4 direct, q quit]: ', { signal: promptSignal })).trim().toLowerCase();
      if (['q', 'quit', 'exit'].includes(answer)) return undefined;
      mode = modes[answer];
    }
    while (true) {
      const task = (await terminal.question('Task: ', { signal: promptSignal })).trim();
      if (task && task.length <= 20000) return { mode, task };
      streams.output.write('Provide a task of 1–20,000 characters.\n');
    }
  } catch (error) {
    if (promptSignal.aborted) return undefined;
    throw error;
  } finally { terminal.close(); }
}

/** Explicit task arguments run once; menu sessions return to a fresh mode prompt. */
export async function runSession(initial: SessionArgs, options: {
  signal: AbortSignal;
  prompt(initialMode?: Mode): Promise<TaskSelection | undefined>;
  run(selection: SessionArgs): Promise<number>;
}): Promise<number> {
  if (options.signal.aborted) return 130;
  if (initial.task) return options.run(initial);
  let exitCode = 0;
  let initialMode = initial.mode;
  while (!options.signal.aborted) {
    const selection = await options.prompt(initialMode);
    if (!selection || options.signal.aborted) break;
    initialMode = undefined;
    exitCode = await options.run({ ...initial, ...selection });
  }
  return options.signal.aborted ? 130 : exitCode;
}
