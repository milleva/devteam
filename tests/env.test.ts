import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../config/env.js';

const base = { OPENAI_API_KEY: 'test-offline-secret', GPT_MODEL: 'test-model' };
test('environment defaults and individual model fallback', () => {
  const config = loadConfig({ ...base, PROGRAMMER_MODEL: 'programmer-model', ARCHITECT_MODEL: ' ' });
  assert.deepEqual(config.models, { architect: 'test-model', programmer: 'programmer-model', reviewer: 'test-model' });
  assert.equal(config.maxDevIterations, 3);
  assert.deepEqual(config.maxTurns, { architect: 15, programmer: 30, reviewer: 20 });
  assert.equal(config.unityProjectPath, undefined);
  assert.equal(config.maxModelOutputTokens, 8192);
});
test('all individual models work without a common model', () => {
  assert.equal(loadConfig({ OPENAI_API_KEY: 'test', ARCHITECT_MODEL: 'a', PROGRAMMER_MODEL: 'p', REVIEWER_MODEL: 'r' }).models.architect, 'a');
});
test('invalid environment values fail without exposing input or credentials', () => {
  for (const patch of [
    { OPENAI_API_KEY: '' }, { GPT_MODEL: '' }, { UNITY_PROJECT_PATH: '../game' },
    { UNITY_MCP_URL: 'ftp://localhost' }, { UNITY_MCP_URL: 'http://user:password@localhost' },
    { UNITY_MCP_URL: 'http://localhost/mcp?token=secret' },
    { MAX_DEV_ITERATIONS: '-1' }, { MAX_DEV_ITERATIONS: '21' }, { MAX_DEV_ITERATIONS: '1.5' },
    { MAX_PROGRAMMER_TURNS: 'NaN' }, { MAX_ARCHITECT_TURNS: '0' }, { MAX_REVIEWER_TURNS: '201' },
    { MAX_MODEL_OUTPUT_TOKENS: '0' }, { MAX_MODEL_OUTPUT_TOKENS: '128001' },
  ]) assert.throws(() => loadConfig({ ...base, ...patch }), error => error instanceof Error && !error.message.includes(base.OPENAI_API_KEY));
});
test('zero fix rounds is valid and separate from model turns', () => {
  const config = loadConfig({ ...base, MAX_DEV_ITERATIONS: '0', MAX_PROGRAMMER_TURNS: '50' });
  assert.equal(config.maxDevIterations, 0);
  assert.equal(config.maxTurns.programmer, 50);
});
test('embedded model quotes are rejected before making API calls', () => {
  assert.throws(() => loadConfig({ ...base, REVIEWER_MODEL: '"test-model"' }), /REVIEWER_MODEL contains/);
});
