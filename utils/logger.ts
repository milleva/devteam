export interface ActivityEvent {
  timestamp: string;
  type: string;
  message: string;
  data?: Record<string, string | number | boolean>;
}
export type EventSink = (event: ActivityEvent) => void;

export function redact(text: string, secrets: readonly string[] = []): string {
  let safe = text.replace(/\bsk-[a-zA-Z0-9_-]+/g, '[REDACTED]');
  for (const secret of secrets) {
    if (secret) safe = safe.split(secret).join('[REDACTED]');
  }
  return safe.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '');
}

export class Logger {
  constructor(
    private readonly sink: EventSink = event => {
      const details = event.data ? ` ${JSON.stringify(event.data)}` : '';
      console.error(`${event.timestamp} [${event.type}] ${event.message}${details}`);
    },
    private readonly secrets: readonly string[] = [],
  ) {}

  emit(type: string, message: string, data?: ActivityEvent['data']): void {
    const safeData = data && Object.fromEntries(Object.entries(data).map(([key, value]) => [
      key, typeof value === 'string' ? redact(value, this.secrets) : value,
    ]));
    this.sink({ timestamp: new Date().toISOString(), type, message: redact(message, this.secrets), data: safeData });
  }

  error(error: unknown): void {
    const kind = error instanceof Error ? error.name : 'UnknownError';
    this.emit('error', 'Operation failed; raw request details suppressed.', { kind });
  }
}
