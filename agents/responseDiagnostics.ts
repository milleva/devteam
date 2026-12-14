import OpenAI from 'openai';
import { OpenAIProvider, type ModelProvider } from '@openai/agents';

type Tokens = { inputTokens: number; outputTokens: number; totalTokens: number };
export type ResponseDiagnostic = { responseStatus?: string; incompleteReason?: string; responseErrorCode?: string; request_id?: string; modelUsage?: Tokens;
  requestMaxOutputTokens?: number; responseMaxOutputTokens?: number; toolCount?: number; outputItems?: number };

/** Extract only bounded status/usage metadata. Prompts, outputs and raw responses are never retained. */
export function responseDiagnostic(value: unknown, requestId: string | null): ResponseDiagnostic {
  if (!value || typeof value !== 'object') return {};
  const data = value as Record<string, unknown>;
  if (!['incomplete', 'failed'].includes(String(data.status))) return {};
  const result: ResponseDiagnostic = { responseStatus: String(data.status) };
  if (Number.isSafeInteger(data.max_output_tokens) && Number(data.max_output_tokens) >= 0) result.responseMaxOutputTokens = Number(data.max_output_tokens);
  if (Array.isArray(data.output)) result.outputItems = data.output.length;
  const details = data.incomplete_details as { reason?: unknown } | undefined;
  if (details?.reason != null) result.incompleteReason = ['max_output_tokens', 'content_filter'].includes(String(details.reason)) ? String(details.reason) : 'unknown';
  const error = data.error as { code?: unknown } | undefined;
  if (typeof error?.code === 'string' && /^[a-zA-Z0-9_-]{1,96}$/.test(error.code)) result.responseErrorCode = error.code;
  if (requestId && /^[a-zA-Z0-9_-]{1,96}$/.test(requestId)) result.request_id = requestId;
  const usage = data.usage as Record<string, unknown> | undefined;
  if (usage && ['input_tokens', 'output_tokens', 'total_tokens'].every(key => typeof usage[key] === 'number' && Number.isSafeInteger(usage[key]) && usage[key] >= 0))
    result.modelUsage = { inputTokens: Number(usage.input_tokens), outputTokens: Number(usage.output_tokens), totalTokens: Number(usage.total_tokens) };
  return result;
}

/** The SDK drops incomplete_details when it throws; preserve that metadata on the exception. */
export function diagnosticProvider(apiKey: string, fetchImpl: typeof fetch = globalThis.fetch): ModelProvider {
  return { async getModel(name) {
    let diagnostic: ResponseDiagnostic = {};
    const client = new OpenAI({ apiKey, fetch: async (url, init) => {
      const response = await fetchImpl(url, init);
      try {
        diagnostic = responseDiagnostic(await response.clone().json(), response.headers.get('x-request-id'));
        if (diagnostic.responseStatus && typeof init?.body === 'string') {
          const request = JSON.parse(init.body);
          if (Number.isSafeInteger(request.max_output_tokens)) diagnostic.requestMaxOutputTokens = request.max_output_tokens;
          if (Array.isArray(request.tools)) diagnostic.toolCount = request.tools.length;
        }
      }
      catch { /* Diagnostic collection must not replace the original transport outcome. */ }
      return response;
    } });
    const model = await new OpenAIProvider({ openAIClient: client }).getModel(name);
    return {
      async getResponse(request) {
        diagnostic = {};
        try { return await model.getResponse(request); }
        catch (error) {
          if (error && typeof error === 'object') {
            try { Object.assign(error, diagnostic); } catch { /* Preserve even a frozen original exception. */ }
          }
          throw error;
        }
      },
      getStreamedResponse() { throw new Error('Diagnostic provider requires non-streaming execution.'); },
    };
  } };
}
