import { ProjectLeaseError } from './projectLease.js';

export interface ActivityEvent {
  timestamp: string;
  type: string;
  message: string;
  data?: Record<string, string | number | boolean>;
}
export type EventSink = (event: ActivityEvent) => void;

export function errorDiagnostic(error: unknown): ActivityEvent['data'] {
  const data: NonNullable<ActivityEvent['data']> = {};
  const knownCodes = new Set(['RUN_TOKEN_BUDGET', 'model_not_found', 'invalid_api_key', 'insufficient_quota', 'rate_limit_exceeded', 'invalid_json_schema', 'invalid_function_parameters', 'unsupported_parameter', 'unsupported_value', 'invalid_value', 'context_length_exceeded', 'ECONNREFUSED', 'ENOTFOUND', 'ETIMEDOUT', 'ECONNRESET']);
  let current = error;
  for (let depth = 0; depth < 5 && current && typeof current === 'object'; depth++) {
    const item = current as Record<string, unknown>;
    if (typeof item.status === 'number' && item.status >= 100 && item.status <= 599) data.status = item.status;
    if (typeof item.code === 'string' && knownCodes.has(item.code)) data.code = item.code;
    if (typeof item.param === 'string' && /^(model|text\.format(?:\.[a-z_]+)*|tools(?:\[\d+\]|\.\d+)?(?:\.[a-z_]+)*|parallel_tool_calls|temperature|reasoning(?:\.[a-z_]+)*)$/.test(item.param)) data.parameter = item.param;
    current = item.cause;
  }
  if (data.code === 'RUN_TOKEN_BUDGET') data.hint = 'Configured run or direct-mode token budget reached.';
  else if (data.code === 'model_not_found' || data.status === 404) data.hint = 'Check that the configured API model ID exists and your API project has access.';
  else if (data.status === 401) data.hint = 'Check OPENAI_API_KEY and the API project credentials.';
  else if (data.status === 429) data.hint = 'Check API quota, billing and rate limits.';
  else if (data.status === 400) data.hint = 'The API rejected the request. Check the reported parameter and model capabilities.';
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
    this.emit('error', error instanceof ProjectLeaseError ? error.message : 'Operation failed; raw request details suppressed.', { kind, ...(stage && { stage }), ...errorDiagnostic(error) });
  }
}
