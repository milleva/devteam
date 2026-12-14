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
  let current = error;
  for (let depth = 0; depth < 5 && current && typeof current === 'object'; depth++) {
    const item = current as Record<string, unknown>;
    const body = item.error && typeof item.error === 'object' ? item.error as Record<string,unknown> : {};
    const code = body.code ?? item.code, type = body.type ?? item.type, param = body.param ?? item.param;
    if (typeof item.status === 'number' && item.status >= 100 && item.status <= 599) data.status = item.status;
    if (identifier(code)) data.code = redact(code,secrets);
    if (identifier(type)) data.errorType = redact(type,secrets);
    if (typeof param === 'string' && /^[a-zA-Z_][a-zA-Z0-9_.[\]-]{0,255}$/.test(param)) data.parameter = redact(param,secrets);
    if (identifier(item.request_id)) data.requestId = redact(item.request_id,secrets);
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
  if (data.code === 'RUN_TOKEN_BUDGET') data.hint = 'Configured run or direct-mode token budget reached.';
  else if (['invalid_json_schema','invalid_function_parameters'].includes(String(data.code)) || /invalid schema/i.test(String(data.originalMessage))) data.hint = 'API rejected the schema'+(tool?' for '+tool:'')+'. Inspect the run report.';
  else if (data.code === 'insufficient_quota') data.hint = 'API quota exhausted. Check project billing and usage limits.';
  else if (data.status === 429 || data.code === 'rate_limit_exceeded') data.hint = 'API rate limit reached. Retry after the rate limit resets.';
  else if (data.status === 403 || data.code === 'insufficient_permissions') data.hint = 'API project permissions do not allow this operation.';
  else if (data.code === 'model_not_found' || data.status === 404) data.hint = 'Check that the configured API model ID exists and your API project has access.';
  else if (data.status === 401) data.hint = 'Check OPENAI_API_KEY and the API project credentials.';
  else if (data.code === 'unsupported_parameter' || data.code === 'unsupported_value') data.hint = 'Configured model rejected '+(data.parameter ?? 'a request parameter')+'.';
  else if (data.status === 400) data.hint = 'The API rejected the request. Inspect the run report.';
  else if (data.code) data.hint = 'Check API connectivity or the reported API error code.';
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
  captureError(error:unknown, tools:readonly string[]) {
    const detail = errorDiagnostic(error,tools,this.secrets);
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
