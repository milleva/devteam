import { implementationSchema, planSchema, qaSchema, type Implementation, type Plan, type QA } from './schemas.js';
import { Logger } from '../utils/logger.js';

/** Provider boundary: workflow control contains no SDK or provider types. */
export interface DevelopmentTeam {
  architect(context: DevelopmentContext): Promise<unknown>;
  programmer(context: DevelopmentContext): Promise<unknown>;
  reviewer(context: DevelopmentContext): Promise<unknown>;
}
export interface EditorObservations {
  objects: { target: string; verified: boolean; property?: string; properties?: unknown; expected?: unknown; observed?: { state: { name: string; componentTypes: string[] }; mismatches: string[] } }[];
  scene: { path?: string; isDirty?: boolean };
}
export interface DevelopmentContext {
  editorState?: EditorObservations;
  confirmedChanges?: string[];
  task: string;
  planningOnly: boolean;
  inspection?: boolean;
  direct?: boolean;
  fixRound: number;
  plan?: Plan;
  history: Array<{ implementation: Implementation; qa: QA }>;
  implementation?: Implementation;
}
export interface DevelopmentResult extends DevelopmentContext {
  qa?: QA;
  reason?: string;
  requiresHumanReview: true;
  status: 'qa_approved' | 'needs_attention' | 'planning_only' | 'blocked' | 'inspected';
}

export function qaPasses(qa: QA, plan: Plan): boolean {
  return qa.approved && qa.issues.length === 0 && !qa.tests.some(test => test.status === 'failed') &&
    plan.acceptanceCriteria.every(criterion => {
      const results = qa.acceptanceResults.filter(result => result.criterion === criterion);
      return results.length === 1 && results[0]?.status === 'met';
    });
}

export async function developFeature(
  task: string,
  team: DevelopmentTeam,
  options: { maxFixRounds: number; planningOnly: boolean; logger?: Logger; inspection?: boolean; unavailable?: string; approvePlan?: (plan: Plan) => Promise<boolean>; inspectEditor?: () => Promise<EditorObservations>; progress?: () => { mutations: number; blockers: string[]; changes?: string[] } },
): Promise<DevelopmentResult> {
  if (!Number.isInteger(options.maxFixRounds) || options.maxFixRounds < 0 || options.maxFixRounds > 20) {
    throw new Error('maxFixRounds must be an integer between 0 and 20.');
  }
  if (!task.trim()) throw new Error('A task is required.');
  const logger = options.logger ?? new Logger();
  const context: DevelopmentContext = { task, inspection: options.inspection, planningOnly: options.planningOnly, fixRound: 0, history: [] };
  const input = () => structuredClone(context);
  logger.emit('stage', 'Architect: defining requirements and acceptance criteria.');
  context.plan = planSchema.parse(await team.architect(input()));
  logger.emit('plan', [context.plan.summary, ...context.plan.requirements, ...context.plan.implementationPlan, ...context.plan.constraints, ...context.plan.acceptanceCriteria].join('\n  • '));
  const stop = (reason: string): DevelopmentResult => ({ ...context, qa: context.history.at(-1)?.qa, status: 'blocked', reason, requiresHumanReview: true });
  if (options.inspection) return { ...context, status: 'inspected', requiresHumanReview: true };
  if (options.unavailable) return stop(options.unavailable);
  if (!options.planningOnly && !await options.approvePlan?.(context.plan)) return stop('Plan was not approved. Review the plan and restart in an interactive terminal to proceed.');
  let previousFindings: string | undefined;
  let qa!: QA;
  for (let round = 0; round <= options.maxFixRounds; round++) {
    context.fixRound = round;
    logger.emit('stage', round === 0 ? 'Programmer: initial implementation.' : 'Programmer: fixing QA findings.', { fixRound: round });
    const before = options.progress?.();
    context.implementation = implementationSchema.parse(await team.programmer(input()));
    if (options.planningOnly && (context.implementation.completedChanges.length || context.implementation.modifiedFiles.length)) {
      throw new Error('Planning-only output incorrectly claims completed changes.');
    }
    const report = context.implementation;
    const after = options.progress?.();
    context.editorState = await options.inspectEditor?.();
    context.confirmedChanges = after?.changes;
    const observed = context.editorState?.objects.filter(o => o.observed) ?? [];
    for (const object of observed) {
      const description = 'Observed in Editor: ' + object.target + ' (' + object.observed!.state.componentTypes.join(', ') + ')';
      if (!report.completedChanges.includes(description)) report.completedChanges.push(description);
    }
    logger.emit('implementation', [report.summary, ...report.completedChanges, ...report.modifiedFiles.map(v => 'File: ' + v), ...report.tests.map(t => t.name + ': ' + t.status), ...report.limitations].join('\n'));
    const noNewMutation = before && after ? after.mutations === before.mutations : !report.completedChanges.length && !report.modifiedFiles.length;
    const cumulativeProgress = !!after?.mutations || observed.length > 0 || !!context.editorState?.objects.some(o => o.property && o.verified);
    if (!options.planningOnly && noNewMutation && !cumulativeProgress) {
      const reasons = after?.blockers.slice(before?.blockers.length ?? 0) ?? [];
      return stop([...new Set([...reasons, ...report.limitations]), 'No project change was confirmed. Review the tool availability and failures above, then approve a concrete operation or revise the task.'].join(' '));
    }
    logger.emit('stage', 'Reviewer: checking acceptance criteria.', { fixRound: round });
    qa = qaSchema.parse(await team.reviewer(input()));
    for (const object of context.editorState?.objects ?? []) {
      if (!object.verified) {
        qa.approved = false;
        qa.issues.push({ severity: 'major', description: 'Live verification incomplete or requested properties differ for ' + object.target,
          suggestedFix: 'Inspect the current instance and compare its properties before making further changes.' });
      }
    }
    logger.emit('qa', 'QA review complete.', { approved: qaPasses(qa, context.plan), issues: qa.issues.length, fixRound: round });
    for (const issue of qa.issues) logger.emit('qa_finding', issue.description, { severity: issue.severity, fixRound: round });
    context.history.push({ implementation: context.implementation, qa });
    logger.emit('review', [qa.summary, ...qa.tests.map(t => t.name + ': ' + t.status), ...qa.acceptanceResults.filter(r => r.status !== 'met').map(r => r.criterion + ': ' + r.status)].join('\n'));
    if (qaPasses(qa, context.plan) || options.planningOnly) break;
    if (noNewMutation && cumulativeProgress) return stop('Earlier project changes are recorded. This round made no additional confirmed change and QA still has unresolved findings.');
    const findings = JSON.stringify([...qa.issues.map(i => i.description.trim().toLowerCase()), ...qa.acceptanceResults.filter(r => r.status !== 'met').map(r => r.criterion + ':' + r.status)].sort());
    if (previousFindings === findings) return stop('QA reported the same unresolved findings after a fix. Review them before restarting.');
    previousFindings = findings;
  }
  return {
    ...context, qa, requiresHumanReview: true,
    status: options.planningOnly ? 'planning_only' : qaPasses(qa, context.plan) ? 'qa_approved' : 'needs_attention',
  };
}
