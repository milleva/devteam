import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { redact } from './logger.js';

export interface ApprovalRequest {
  operation: string;
  target: string;
  details: string;
}
/** Host-only callback; approval can never be supplied by a model argument. */
export type Approve = (request: ApprovalRequest) => Promise<boolean>;

export function terminalApproval(secrets: readonly string[], signal?: AbortSignal): Approve {
  return async request => {
    if (!stdin.isTTY || !stdout.isTTY || signal?.aborted) return false;
    const terminal = createInterface({ input: stdin, output: stdout });
    try {
      const preview = redact(`${request.operation}: ${request.target}\n${request.details}`, secrets);
      const answer = await terminal.question(`\n${preview}\nType yes to approve this operation: `, { signal });
      return answer.trim().toLowerCase() === 'yes';
    } finally { terminal.close(); }
  };
}
