import { ProjectLeaseError } from './projectLease.js';

export interface ActivityEvent {
  timestamp: string;
  type: string;
  message: string;
  data?: Record<string, string | number | boolean>;
}
export type EventSink = (event: ActivityEvent) => void;

export function errorDiagnostic(error: unknown, tools: readonly string[] = [], secrets:readonly string[] = []): NonNullable<ActivityEvent['data']> {
  const data: NonNullable<ActivityEvent['data']> = {};
  const identifier = (v:unknown): v is string => typeof v === 'string' && /^[a-zA-Z0-9_-]{1,96}$/.test(v);
  data.kind = error instanceof Error && identifier(error.name) ? redact(error.name,secrets) : 'UnknownError';
  let current = error;
  for (let depth = 0; depth < 5 && current && typeof current === 'object'; depth++) {
    const item = current as Record<string, unknown>;
    if (identifier(item.name) && item.name !== 'Error') data.causeKind = redact(item.name,secrets);
    const body = item.error && typeof item.error === 'object' ? item.error as Record<string,unknown> : {};
    const code = body.code ?? item.code, type = body.type ?? item.type, param = body.param ?? item.param;
    if (typeof item.status === 'number' && item.status >= 100 && item.status <= 599) data.status = item.status;
    if (identifier(code)) data.code = redact(code,secrets);
    if (identifier(type)) data.errorType = redact(type,secrets);
    if (typeof param === 'string' && /^[a-zA-Z_][a-zA-Z0-9_.[\]-]{0,255}$/.test(param)) data.parameter = redact(param,secrets);
    if (identifier(item.request_id)) data.requestId = redact(item.request_id,secrets);
    if (['incomplete','failed'].includes(String(item.responseStatus))) data.responseStatus = String(item.responseStatus);
    if (['max_output_tokens','content_filter','unknown'].includes(String(item.incompleteReason))) data.incompleteReason = String(item.incompleteReason);
    if (identifier(item.responseErrorCode)) data.responseErrorCode = redact(item.responseErrorCode,secrets);
    for (const key of ['requestMaxOutputTokens','responseMaxOutputTokens','toolCount','outputItems'])
      if (typeof item[key] === 'number' && Number.isSafeInteger(item[key]) && item[key] >= 0) data[key] = item[key];
    // Keep only a known SDK terminal status, never a request-bearing message or state object.
    const terminal = typeof item.message === 'string' ? item.message.match(/^OpenAI Responses request ended with unsuccessful terminal state "(response\.(?:failed|incomplete|error))"\.$/) : null;
    if (terminal) data.terminalState = terminal[1]!;
    // SDK error messages can include request bodies. Keep the provider's error.message only.
    if (typeof body.message === 'string') {
      const line = body.message.split(/[\r\n]|authorization|proxy-authorization|api[-_ ]?key|credentials?|cookie|headers?|request body|password|bearer |basic |client.secret|access.token/i)[0]!;
      data.originalMessage = redact(line.replace(/https?:\/\/[^\s]+/g,'[URL]'),secrets).slice(0,600);
    }
    current = item.cause;
  }
  const index = String(data.parameter ?? '').match(/^tools(?:\[(\d+)\]|\.(\d+))/);
  const named = String(data.originalMessage ?? '').match(/(?:function|tool) ['"]([\w-]+)['"]/i)?.[1];
  const tool = named && tools.includes(named) ? named : index ? tools[Number(index[1] ?? index[2])] : undefined;
  if (tool) data.tool = tool;
  if (data.kind === 'MaxTurnsExceededError' || data.causeKind === 'MaxTurnsExceededError') data.hint = 'Agent reached its configured model-turn limit before producing a final report. Prefer batch inspection for multiple targets.';
  else if (data.kind === 'AbortError' || data.causeKind === 'AbortError') data.hint = 'Agent execution was cancelled.';
  else if (data.incompleteReason === 'max_output_tokens') data.hint = 'The model response hit its output-token limit before producing usable output.';
  else if (data.incompleteReason === 'content_filter') data.hint = 'The API returned an incomplete response because of its content filter; no partial tool call was executed.';
  else if (data.terminalState) data.hint = 'The model response ended in '+data.terminalState+' before producing usable output.';
  else if (['APIConnectionError','APIConnectionTimeoutError','ModelTimeoutError'].some(kind => data.kind === kind || data.causeKind === kind)) data.hint = 'The API connection failed or timed out before returning a model response. Check connectivity and retry.';
  else if (data.code === 'RUN_TOKEN_BUDGET') data.hint = 'Configured run or direct-mode token budget reached.';
  else if (['invalid_json_schema','invalid_function_parameters'].includes(String(data.code)) || /invalid schema/i.test(String(data.originalMessage))) data.hint = 'API rejected the schema'+(tool?' for '+tool:'')+'. Inspect the run report.';
  else if (data.code === 'insufficient_quota') data.hint = 'API quota exhausted. Check project billing and usage limits.';
  else if (data.status === 429 || data.code === 'rate_limit_exceeded') data.hint = 'API rate limit reached. Retry after the rate limit resets.';
  else if (data.status === 403 || data.code === 'insufficient_permissions') data.hint = 'API project permissions do not allow this operation.';
  else if (data.code === 'model_not_found' || data.status === 404) data.hint = 'Check that the configured API model ID exists and your API project has access.';
  else if (data.status === 401) data.hint = 'Check OPENAI_API_KEY and the API project credentials.';
  else if (data.code === 'unsupported_parameter' || data.code === 'unsupported_value') data.hint = 'Configured model rejected '+(data.parameter ?? 'a request parameter')+'.';
  else if (data.status === 400) data.hint = 'The API rejected the request. Inspect the run report.';
  else if (data.code) data.hint = 'Check API connectivity or the reported API error code.';
  else if (data.kind === 'ModelBehaviorError' || data.causeKind === 'ModelBehaviorError') data.hint = 'The SDK could not use the model output. Inspect the error type and last tool in the run report.';
  else if (data.kind === 'UserError' || data.causeKind === 'UserError') data.hint = 'The SDK rejected the agent or tool configuration before completion. Inspect the tool schema audit.';
  else if (data.kind === 'ZodError') data.hint = 'The agent report or tool output failed structured validation.';
  else data.hint = 'Agent execution failed before a final report. Inspect the diagnostic error type and cause in the run report.';
  return data;
}

export function redact(text: string, secrets: readonly string[] = []): string {
  let safe = text.replace(/\bsk-[a-zA-Z0-9_-]+/g, '[REDACTED]');
  for (const secret of secrets) {
    if (secret) safe = safe.split(secret).join('[REDACTED]');
  }
  safe = safe.replace(/(Bearer\s+)[^\s"']+/gi, '$1[REDACTED]')
    .replace(/((?:api[_-]?key|password|access[_-]?token|client[_-]?secret)["']?\s*[:=]\s*["']?)[^\s,"']+/gi, '$1[REDACTED]');
  return safe.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '');
}

export class Logger {
  totalTokens = 0;
  modelRequests = 0;
  toolResponseBytes = 0;
  readonly diagnostics: NonNullable<ActivityEvent['data']>[] = [];
  captureError(error:unknown, tools:readonly string[], context: ActivityEvent['data'] = {}) {
    const detail = {...errorDiagnostic(error,tools,this.secrets), ...context};
    if (Object.keys(detail).length) this.diagnostics.push(detail);
    const { originalMessage: _message, ...summary } = detail;
    return summary;
  }
  private receivedUsage = false;

  constructor(
    private readonly sink: EventSink = event => {
      const details = event.data ? ` ${JSON.stringify(event.data)}` : '';
      console.error(`${event.timestamp} [${event.type}] ${event.message}${details}`);
    },
    private readonly secrets: readonly string[] = [],
    private readonly observe?: EventSink,
  ) {}

  emit(type: string, message: string, data?: ActivityEvent['data']): void {
    if (type === 'model_request') this.modelRequests++;
    if (type === 'tool_end' && typeof data?.responseBytes === 'number') this.toolResponseBytes += data.responseBytes;
    if (type === 'model_usage') this.receivedUsage = true;
    if ((type === 'model_usage' || (type === 'agent_end' && !this.receivedUsage)) && typeof data?.totalTokens === 'number') this.totalTokens += data.totalTokens;
    const safeData = data && Object.fromEntries(Object.entries(data).map(([key, value]) => [
      key, typeof value === 'string' ? redact(value, this.secrets) : value,
    ]));
    const event = { timestamp: new Date().toISOString(), type, message: redact(message, this.secrets), data: safeData };
    this.sink(event);
    this.observe?.(event);
  }

  error(error: unknown, stage?: string): void {
    const kind = error instanceof Error ? error.name : 'UnknownError';
    this.emit('error', error instanceof ProjectLeaseError ? error.message : 'Operation failed; raw request details suppressed.', { kind, ...(stage && { stage }), ...this.captureError(error,[]) });
  }
}
