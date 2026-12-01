import { z } from 'zod';

export const planSchema = z.object({
  summary: z.string(),
  requirements: z.array(z.string()).min(1),
  implementationPlan: z.array(z.string()).min(1),
  acceptanceCriteria: z.array(z.string()).min(1),
  constraints: z.array(z.string()),
});
export const testEvidenceSchema = z.object({
  name: z.string(),
  status: z.enum(['passed', 'failed', 'not_run']),
  evidence: z.string().describe('Tool and actual result, or reason the test was not run.'),
});
export const implementationSchema = z.object({
  summary: z.string(),
  completedChanges: z.array(z.string()),
  proposedChanges: z.array(z.string()),
  modifiedFiles: z.array(z.string()),
  tests: z.array(testEvidenceSchema),
  limitations: z.array(z.string()),
});
export const qaSchema = z.object({
  approved: z.boolean(),
  summary: z.string(),
  issues: z.array(z.object({
    severity: z.enum(['critical', 'major', 'minor']),
    description: z.string(),
    suggestedFix: z.string(),
  })),
  acceptanceResults: z.array(z.object({
    criterion: z.string(),
    status: z.enum(['met', 'not_met', 'unverified']),
    evidence: z.string(),
  })),
  tests: z.array(testEvidenceSchema),
});
export type Plan = z.infer<typeof planSchema>;
export type Implementation = z.infer<typeof implementationSchema>;
export type QA = z.infer<typeof qaSchema>;
