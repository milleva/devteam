import { test } from 'node:test';
import assert from 'node:assert/strict';
import { developFeature, qaPasses, type DevelopmentTeam, type DevelopmentContext } from '../workflows/developFeature.js';
import { planSchema, implementationSchema, qaSchema, type QA } from '../workflows/schemas.js';
import { Logger } from '../utils/logger.js';
const logger = new Logger(() => {});
const plan = { summary: 'Plan', requirements: ['Jump'], implementationPlan: ['Implement Jump'], acceptanceCriteria: ['Player jumps'], constraints: [] };
const implementation = { summary: 'Proposal', completedChanges: [], proposedChanges: ['Jump'], modifiedFiles: [], tests: [], limitations: [] };
const qa = { approved: false, summary: 'Not implemented', issues: [{ severity: 'major' as const, description: 'Missing jump', suggestedFix: 'Implement it' }], acceptanceResults: [{ criterion: 'Player jumps', status: 'not_met' as const, evidence: 'Inspected file' }], tests: [] };
const passing = { ...qa, approved: true, issues: [], acceptanceResults: [{ criterion: 'Player jumps', status: 'met' as const, evidence: 'Observed' }] };
function team(reviews: QA[] = [qa]) {
  const calls = { architect: 0, programmer: 0, reviewer: 0 };
  const inputs: DevelopmentContext[] = [];
  const agents: DevelopmentTeam = {
    architect: async () => { calls.architect++; return plan; },
    programmer: async context => { calls.programmer++; inputs.push(context); return context.planningOnly ? implementation : { ...implementation, completedChanges: ['Implemented change'] }; },
    reviewer: async () => { const result = reviews[Math.min(calls.reviewer, reviews.length - 1)]; calls.reviewer++; return result; },
  };
  return { agents, calls, inputs };
}
test('initial implementation plus exactly N fix rounds, independent of SDK turns', async () => {
  for (const rounds of [0, 1, 3]) {
    const t = team(Array.from({ length: rounds + 1 }, (_, i) => ({ ...qa, issues: [{ ...qa.issues[0]!, description: 'Issue ' + i }] })));
    const result = await developFeature('Original task', t.agents, { maxFixRounds: rounds, planningOnly: false, approvePlan: async () => true, logger });
    assert.deepEqual(t.calls, { architect: 1, programmer: rounds + 1, reviewer: rounds + 1 });
    assert.equal(result.fixRound, rounds);
    assert.equal(result.status, 'needs_attention');
    assert.equal(result.requiresHumanReview, true);
    assert.equal(t.inputs.at(-1)?.task, 'Original task');
    assert.deepEqual(t.inputs.at(-1)?.plan, plan);
    assert.equal(t.inputs.at(-1)?.history.length, rounds);
  }
});
test('workflow stops early after verified QA approval', async () => {
  const t = team([qa, passing]);
  const result = await developFeature('Task', t.agents, { maxFixRounds: 3, planningOnly: false, approvePlan: async () => true, logger });
  assert.equal(t.calls.programmer, 2);
  assert.equal(result.status, 'qa_approved');
});
test('approval flag cannot bypass missing criteria, issues or failed test evidence', () => {
  assert.equal(qaPasses(passing, plan), true);
  assert.equal(qaPasses({ ...passing, acceptanceResults: [] }, plan), false);
  assert.equal(qaPasses({ ...passing, issues: qa.issues }, plan), false);
  assert.equal(qaPasses({ ...passing, tests: [{ name: 'Runtime', status: 'failed', evidence: 'Error' }] }, plan), false);
});
test('planning-only mode runs all roles once without attempting fixes', async () => {
  const t = team();
  const result = await developFeature('Task', t.agents, { maxFixRounds: 3, planningOnly: true, logger });
  assert.deepEqual(t.calls, { architect: 1, programmer: 1, reviewer: 1 });
  assert.equal(result.status, 'planning_only');
  assert.equal(t.inputs[0]?.planningOnly, true);
});
test('structured output validation rejects malformed reports and false planning claims', async () => {
  assert.equal(planSchema.safeParse({ ...plan, acceptanceCriteria: [] }).success, false);
  assert.equal(implementationSchema.safeParse({ summary: 'Incomplete' }).success, false);
  assert.equal(qaSchema.safeParse({ ...qa, approved: 'true' }).success, false);
  const t = team();
  t.agents.reviewer = async () => ({ approved: 'yes' });
  await assert.rejects(developFeature('Task', t.agents, { maxFixRounds: 1, planningOnly: false, approvePlan: async () => true, logger }));
  t.agents.programmer = async () => ({ ...implementation, completedChanges: ['Claimed modification'] });
  await assert.rejects(developFeature('Task', t.agents, { maxFixRounds: 1, planningOnly: true, logger }));
});
test('provider input mutation cannot change original plan or history', async () => {
  const t = team([qa, passing]);
  t.agents.programmer = async context => { context.plan!.requirements[0] = 'Mutated'; context.task = 'Changed'; return implementation; };
  const result = await developFeature('Original', t.agents, { maxFixRounds: 1, planningOnly: false, approvePlan: async () => true, logger });
  assert.equal(result.task, 'Original');
  assert.deepEqual(result.plan, plan);
});
test('invalid round limits fail before invoking any provider', async () => {
  const t = team();
  for (const maxFixRounds of [-1, 1.5, 21, Infinity]) await assert.rejects(developFeature('Task', t.agents, { maxFixRounds, planningOnly: false, approvePlan: async () => true, logger }));
  assert.equal(t.calls.architect, 0);
});
test('declining a plan stops before any implementation or QA', async () => {
  const t = team();
  const result = await developFeature('Jump', t.agents, { planningOnly: false, maxFixRounds: 3, logger,
    approvePlan: async proposed => { assert.deepEqual(proposed, plan); return false; } });
  assert.equal(result.status, 'blocked');
  assert.deepEqual(t.calls, { architect: 1, programmer: 0, reviewer: 0 });
});

test('host evidence stops a zero-progress round, including a denied write', async () => {
  const t = team();
  const result = await developFeature('Jump', t.agents, { planningOnly: false, maxFixRounds: 3, logger,
    approvePlan: async () => true, progress: () => ({ mutations: 0, blockers: t.calls.programmer ? ['APPROVAL_DENIED'] : [] }) });
  assert.equal(result.status, 'blocked');
  assert.match(result.reason!, /APPROVAL_DENIED/);
  assert.deepEqual(t.calls, { architect: 1, programmer: 1, reviewer: 0 });
});

test('identical unresolved QA findings stop after one attempted fix', async () => {
  const t = team();
  const result = await developFeature('Jump', t.agents, { planningOnly: false, maxFixRounds: 3, logger,
    approvePlan: async () => true, progress: () => ({ mutations: t.calls.programmer, blockers: [] }) });
  assert.equal(result.status, 'blocked');
  assert.equal(result.fixRound, 1);
  assert.equal(t.calls.reviewer, 2);
});

test('a later round without writes reviews cumulative live changes before stopping', async () => {
  const t = team([qa, passing]);
  const seen: DevelopmentContext[] = [];
  const review = t.agents.reviewer;
  t.agents.reviewer = async ctx => { seen.push(ctx); return review(ctx); };
  const result = await developFeature('Jump', t.agents, { planningOnly: false, maxFixRounds: 2, logger,
    approvePlan: async () => true, progress: () => ({ mutations: Number(t.calls.programmer > 0), blockers: [], changes: ['create Player'] }),
    inspectEditor: async () => ({ objects: [{ target: 'Player', verified: true, observed: { state: { name: 'Player', componentTypes: ['Transform'] }, mismatches: [] } }], scene: { isDirty: true } }) });
  assert.equal(result.status, 'qa_approved');
  assert.equal(seen.length, 2);
  assert.equal(seen[1]?.editorState?.scene.isDirty, true);
  assert.deepEqual(result.confirmedChanges, ['create Player']);
});

test('direct execution invokes only programmer and separates receipt from verified editor changes', async () => {
  const {executeDirect}=await import('../workflows/direct.js');
  const t=team();
  const receipt={tool:'manage_gameobject',target:'Common',outcome:'succeeded' as const,detail:'acknowledged',mutation:true};
  const report=await executeDirect('Instantiate Common',t.agents,[receipt]);
  assert.deepEqual(t.calls,{architect:0,programmer:1,reviewer:0});
  assert.equal(report.status,'needs_attention');
  assert.equal(t.inputs[0]?.direct,true);
});
