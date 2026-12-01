import { implementationSchema, planSchema, qaSchema, type Implementation, type Plan, type QA } from './schemas.js';
import { Logger } from '../utils/logger.js';

/** Provider boundary: workflow control contains no SDK or provider types. */
export interface DevelopmentTeam {
  architect(context: DevelopmentContext): Promise<unknown>;
  programmer(context: DevelopmentContext): Promise<unknown>;
  reviewer(context: DevelopmentContext): Promise<unknown>;
}
export interface DevelopmentContext {
  task: string;
  planningOnly: boolean;
  fixRound: number;
  plan?: Plan;
  history: Array<{ implementation: Implementation; qa: QA }>;
  implementation?: Implementation;
}
export interface DevelopmentResult extends DevelopmentContext {
  qa: QA;
  requiresHumanReview: true;
  status: 'qa_approved' | 'needs_attention' | 'planning_only';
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
  options: { maxFixRounds: number; planningOnly: boolean; logger?: Logger },
): Promise<DevelopmentResult> {
  if (!Number.isInteger(options.maxFixRounds) || options.maxFixRounds < 0 || options.maxFixRounds > 20) {
    throw new Error('maxFixRounds must be an integer between 0 and 20.');
  }
  if (!task.trim()) throw new Error('A task is required.');
  const logger = options.logger ?? new Logger();
  const context: DevelopmentContext = { task, planningOnly: options.planningOnly, fixRound: 0, history: [] };
  const input = () => structuredClone(context);
  logger.emit('stage', 'Architect: defining requirements and acceptance criteria.');
  context.plan = planSchema.parse(await team.architect(input()));
  let qa!: QA;
  for (let round = 0; round <= options.maxFixRounds; round++) {
    context.fixRound = round;
    logger.emit('stage', round === 0 ? 'Programmer: initial implementation.' : 'Programmer: fixing QA findings.', { fixRound: round });
    context.implementation = implementationSchema.parse(await team.programmer(input()));
    if (options.planningOnly && (context.implementation.completedChanges.length || context.implementation.modifiedFiles.length)) {
      throw new Error('Planning-only output incorrectly claims completed changes.');
    }
    logger.emit('stage', 'Reviewer: checking acceptance criteria.', { fixRound: round });
    qa = qaSchema.parse(await team.reviewer(input()));
    logger.emit('qa', 'QA review complete.', { approved: qaPasses(qa, context.plan), issues: qa.issues.length, fixRound: round });
    for (const issue of qa.issues) logger.emit('qa_finding', issue.description, { severity: issue.severity, fixRound: round });
    context.history.push({ implementation: context.implementation, qa });
    if (qaPasses(qa, context.plan) || options.planningOnly) break;
  }
  return {
    ...context, qa, requiresHumanReview: true,
    status: options.planningOnly ? 'planning_only' : qaPasses(qa, context.plan) ? 'qa_approved' : 'needs_attention',
  };
}
