import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { Logger, redact, type ActivityEvent } from '../utils/logger.js';
import { Mutex } from '../utils/mutex.js';
import { acquireProjectLease } from '../utils/projectLease.js';
import { parseArgs } from '../cli.js';

test('logs redact secrets, suppress request-bearing errors and emit structured timestamps', () => {
  const events: ActivityEvent[] = [];
  const logger = new Logger(event => events.push(event), ['test-secret']);
  logger.emit('test', 'test-secret', { safe: 'sk-exampleCredential' });
  logger.error(new Error('authorization: test-secret; tool arguments and sensitive body'));
  const serialized = JSON.stringify(events);
  assert.ok(!serialized.includes('test-secret'));
  assert.ok(!serialized.includes('exampleCredential'));
  assert.ok(!serialized.includes('authorization'));
  assert.ok(!serialized.includes('sensitive body'));
  assert.ok(events.every(event => Number.isFinite(Date.parse(event.timestamp))));
  assert.equal(redact('\u001b[31mhello'), '[31mhello');
});
test('mutex serializes operations and releases on errors', async () => {
  const mutex = new Mutex();
  const order: number[] = [];
  const results = await Promise.allSettled([
    mutex.run(async () => { order.push(1); await Promise.resolve(); order.push(2); throw new Error('expected'); }),
    mutex.run(async () => { order.push(3); }),
  ]);
  assert.equal(results[0]?.status, 'rejected');
  assert.deepEqual(order, [1, 2, 3]);
});
test('project lease prevents overlapping devteam processes and releases cleanly', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'devteam-lease-')); t.after(() => rm(root, { recursive: true, force: true }));
  const release = await acquireProjectLease(root);
  await assert.rejects(acquireProjectLease(root));
  await release();
  await (await acquireProjectLease(root))();
});
test('CLI supports defaults, custom tasks, planning and help', () => {
  assert.equal(parseArgs([]).task, '');
  assert.deepEqual(parseArgs(['--plan', 'Custom feature']), { task: 'Custom feature', mode: 'planning', verbose: false, help: false });
  assert.equal(parseArgs(['--help']).help, true);
  assert.equal(parseArgs(['--', '--literal']).task, '--literal');
  assert.throws(() => parseArgs(['--unknown']));
});
test('API errors report safe diagnostic fields without raw messages or requests', () => {
  const events: ActivityEvent[] = [];
  const logger = new Logger(event => events.push(event));
  const error = Object.assign(new Error('private request body and credentials'), { status: 404, code: 'model_not_found', param: 'model', headers: { authorization: 'private' } });
  logger.error(new Error('wrapper', { cause: error }));
  assert.equal(events[0]?.data?.status, 404);
  assert.equal(events[0]?.data?.code, 'model_not_found');
  assert.equal(events[0]?.data?.parameter, 'model');
  assert.ok(!JSON.stringify(events).includes('private'));
});

test('API schema diagnostics identify nested tool parameters and retain only sanitized provider fields',()=>{
  const logger=new Logger(()=>{},['sensitive-value']);
  const summary=logger.captureError(new Error('wrapper',{cause:{status:400,request_id:'req_example',headers:{authorization:'Bearer secret'},
    error:{type:'invalid_request_error',code:'invalid_function_parameters',param:'tools[1].parameters.properties.reference',
      message:"Invalid schema for function 'assign_sprite': unsupported starts_with sensitive-value. Authorization: Basic credential"}}}),['read_file','assign_sprite']);
  assert.equal(summary.tool,'assign_sprite');
  assert.equal(summary.requestId,'req_example');
  assert.equal(summary.errorType,'invalid_request_error');
  assert.equal(summary.originalMessage,undefined);
  assert.match(String(logger.diagnostics[0]?.originalMessage),/unsupported starts_with/);
  assert.doesNotMatch(JSON.stringify(logger.diagnostics),/sensitive-value|Basic|credential|Bearer|authorization/i);
  const quota=logger.captureError({status:429,code:'insufficient_quota'},[]);
  const rate=logger.captureError({status:429,code:'rate_limit_exceeded'},[]);
  assert.notEqual(quota.hint,rate.hint);
});
