import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough, Writable } from 'node:stream';
import { promptTask, runSession, type SessionArgs, type Mode } from '../utils/interactiveSession.js';

const initial: SessionArgs = { task: '', mode: undefined, verbose: false, help: false };

function terminal(answers: string[], onPrompt: (text: string) => void = () => {}) {
  const input = new PassThrough();
  let transcript = '';
  const output = new Writable({ write(chunk, _encoding, done) {
    const text = chunk.toString();
    transcript += text;
    if (text.startsWith('Mode [') || text.startsWith('Task:')) {
      onPrompt(text);
      const answer = answers.shift();
      queueMicrotask(() => answer === undefined ? input.end() : input.write(answer + '\n'));
    }
    done();
  } });
  return { input, output, transcript: () => transcript };
}

test('menu sessions prompt for mode and task again after success, blocked and failed runs', async () => {
  let running = false;
  const streams = terminal(['4', 'First task', '2', 'Second task', '1', 'Third task', 'q'], () => {
    assert.equal(running, false, 'The previous run must finish cleanup before the next prompt');
  });
  const controller = new AbortController();
  const seen: SessionArgs[] = [];
  const exitCodes = [0, 2, 1];
  const code = await runSession(initial, {
    signal: controller.signal,
    prompt: mode => promptTask(mode, controller.signal, () => controller.abort(), streams),
    run: async selection => {
      running = true; seen.push(selection);
      try { return exitCodes.shift()!; }
      finally { await new Promise(resolve => setImmediate(resolve)); running = false; }
    },
  });
  assert.equal(code, 1);
  assert.deepEqual(seen.map(({ mode, task }) => ({ mode, task })), [
    { mode: 'direct', task: 'First task' }, { mode: 'planning', task: 'Second task' }, { mode: 'inspection', task: 'Third task' },
  ]);
  assert.equal(streams.transcript().match(/Mode \[/g)?.length, 4);
  assert.equal(streams.transcript().match(/Task:/g)?.length, 3);
  assert.notEqual(seen[0], seen[1]);
  streams.input.destroy(); streams.output.destroy();
});

test('a supplied initial mode applies only to the first menu task and exit codes do not leak across tasks', async () => {
  const modes: Array<Mode | undefined> = [];
  const controller = new AbortController();
  let runs = 0;
  const code = await runSession({ ...initial, mode: 'direct', verbose: true }, {
    signal: controller.signal,
    prompt: async mode => {
      modes.push(mode);
      return modes.length < 3 ? { mode: mode ?? 'planning', task: 'Task ' + modes.length } : undefined;
    },
    run: async selection => { assert.equal(selection.verbose, true); return ++runs === 1 ? 2 : 0; },
  });
  assert.deepEqual(modes, ['direct', undefined, undefined]);
  assert.equal(code, 0);
});

test('explicit task arguments execute once without menu prompts', async () => {
  let runs = 0;
  const args = { ...initial, mode: 'planning' as const, task: 'Single task' };
  const code = await runSession(args, {
    signal: new AbortController().signal,
    prompt: async () => { throw new Error('Must not prompt for an explicit task'); },
    run: async selection => { assert.deepEqual(selection, args); runs++; return 2; },
  });
  assert.equal(code, 2); assert.equal(runs, 1);
});

test('invalid mode and empty task inputs reprompt without executing a task', async () => {
  const streams = terminal(['wrong', '3', ' ', 'Valid task']);
  const controller = new AbortController();
  const selection = await promptTask(undefined, controller.signal, () => controller.abort(), streams);
  assert.deepEqual(selection, { mode: 'development', task: 'Valid task' });
  assert.equal(streams.transcript().match(/Mode \[/g)?.length, 2);
  assert.equal(streams.transcript().match(/Task:/g)?.length, 2);
  streams.input.destroy(); streams.output.destroy();
});

test('EOF at either prompt closes the session without a pending question', async () => {
  for (const answers of [[], ['1']]) {
    const streams = terminal(answers);
    const controller = new AbortController();
    assert.equal(await promptTask(undefined, controller.signal, () => controller.abort(), streams), undefined);
    streams.input.destroy(); streams.output.destroy();
  }
});

test('cancellation exits a pending prompt and does not start another task', async () => {
  const input = new PassThrough();
  const controller = new AbortController();
  const output = new Writable({ write(_chunk, _encoding, done) { queueMicrotask(() => controller.abort()); done(); } });
  let runs = 0;
  const code = await runSession(initial, {
    signal: controller.signal,
    prompt: mode => promptTask(mode, controller.signal, () => controller.abort(), { input, output }),
    run: async () => { runs++; return 0; },
  });
  assert.equal(code, 130); assert.equal(runs, 0);
  input.destroy(); output.destroy();
});
