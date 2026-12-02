import { OpenAIProvider, type ModelProvider } from '@openai/agents';

/** The current non-streaming runner reports exact consumption after each response. */
export function budgetedProvider(limit: number, provider: ModelProvider = new OpenAIProvider()): ModelProvider {
  let used = 0;
  return { async getModel(name) {
    const model = await provider.getModel(name);
    return {
      async getResponse(request) {
        if (used >= limit) throw Object.assign(new Error('Configured run token budget reached.'), {code:'RUN_TOKEN_BUDGET'});
        const response = await model.getResponse(request);
        used += response.usage.totalTokens;
        return response;
      },
      getStreamedResponse() { throw new Error('Budgeted runs require non-streaming execution.'); },
    };
  }};
}
