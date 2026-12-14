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

export function terminalApproval(secrets: readonly string[], signal?: AbortSignal, cancel?: () => void): Approve {
  return async request => {
    if (!stdin.isTTY || !stdout.isTTY || signal?.aborted) {
      console.error('Approval unavailable. Run in an interactive terminal. Operation denied.');
      return false;
    }
    const terminal = createInterface({ input: stdin, output: stdout });
    if (cancel) terminal.once('SIGINT', cancel);
    try {
      const preview = redact(`${request.operation}: ${request.target}\n${request.details}`, secrets);
      const answer = await terminal.question(`\n${preview}\nApprove this operation? Type yes to allow, or no to deny: `, { signal });
      return answer.trim().toLowerCase() === 'yes';
    } finally { terminal.close(); }
  };
}
