import { OpenAIProvider, type ModelProvider } from '@openai/agents';

/** The current non-streaming runner reports exact consumption after each response. */
export function budgetedProvider(limit: number, provider: ModelProvider = new OpenAIProvider(), observe?: (usage:{inputTokens:number;outputTokens:number;totalTokens:number})=>void, requested?:()=>void): ModelProvider {
  let used = 0;
  return { async getModel(name) {
    const model = await provider.getModel(name);
    return {
      async getResponse(request) {
        if (used >= limit) throw Object.assign(new Error('Configured run token budget reached.'), {code:'RUN_TOKEN_BUDGET'});
        requested?.();
        let response;
        try { response = await model.getResponse(request); }
        catch (error) {
          const usage = error && typeof error === 'object' && 'modelUsage' in error ? error.modelUsage as {inputTokens:number;outputTokens:number;totalTokens:number} : undefined;
          if (usage && [usage.inputTokens,usage.outputTokens,usage.totalTokens].every(value=>Number.isSafeInteger(value) && value>=0)) {
            used += usage.totalTokens;
            observe?.(usage);
          }
          throw error;
        }
        used += response.usage.totalTokens;
        observe?.(response.usage);
        return response;
      },
      getStreamedResponse() { throw new Error('Budgeted runs require non-streaming execution.'); },
    };
  }};
}
