import path from 'node:path';
import { z } from 'zod';

const optionalText = z.preprocess(
  value => typeof value === 'string' && !value.trim() ? undefined : value,
  z.string().trim().min(1).optional(),
);
const integer = (fallback: number, min: number, max: number) => z.preprocess(
  value => value === undefined || value === '' ? fallback : Number(value),
  z.number().int().min(min).max(max),
);
const environmentSchema = z.object({
  OPENAI_API_KEY: z.string().trim().min(1),
  GPT_MODEL: optionalText,
  ARCHITECT_MODEL: optionalText,
  PROGRAMMER_MODEL: optionalText,
  REVIEWER_MODEL: optionalText,
  UNITY_PROJECT_PATH: optionalText,
  UNITY_MCP_URL: optionalText,
  MAX_DIRECT_TOKENS: integer(30000, 0, 100000000),
  MAX_DIRECT_TURNS: integer(10, 1, 200),
  MAX_RUN_TOKENS: integer(0, 0, 100000000),
  MAX_MODEL_OUTPUT_TOKENS: integer(8192, 256, 128000),
  MAX_DEV_ITERATIONS: integer(3, 0, 20),
  MAX_PROGRAMMER_TURNS: integer(30, 1, 200),
  MAX_REVIEWER_TURNS: integer(20, 1, 200),
  MAX_ARCHITECT_TURNS: integer(15, 1, 200),
});

export interface AppConfig {
  apiKey: string;
  models: { architect: string; programmer: string; reviewer: string };
  unityProjectPath?: string;
  unityMcpUrl?: string;
  maxRunTokens: number;
  maxModelOutputTokens: number;
  maxDirectTokens: number;
  maxDirectTurns: number;
  maxDevIterations: number;
  maxTurns: { architect: number; programmer: number; reviewer: number };
}

export function loadConfig(source: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = environmentSchema.safeParse(source);
  if (!parsed.success) {
    throw new Error(`Invalid environment fields: ${[...new Set(parsed.error.issues.map(i => i.path[0]))].join(', ')}`);
  }
  const env = parsed.data;
  const models = {
    architect: env.ARCHITECT_MODEL ?? env.GPT_MODEL,
    programmer: env.PROGRAMMER_MODEL ?? env.GPT_MODEL,
    reviewer: env.REVIEWER_MODEL ?? env.GPT_MODEL,
  };
  if (!models.architect || !models.programmer || !models.reviewer) {
    throw new Error('Set GPT_MODEL or provide all three individual agent models.');
  }
  for (const [role, model] of Object.entries(models)) {
    if (model && /[\s"']/.test(model)) {
      throw new Error(`${role.toUpperCase()}_MODEL contains whitespace or embedded quotes. Use a plain API model ID; dotenv removes one outer pair of quotes automatically.`);
    }
  }
  if (env.UNITY_PROJECT_PATH && !path.isAbsolute(env.UNITY_PROJECT_PATH)) {
    throw new Error('UNITY_PROJECT_PATH must be absolute.');
  }
  if (env.UNITY_MCP_URL) {
    let url: URL;
    try { url = new URL(env.UNITY_MCP_URL); } catch { throw new Error('Invalid UNITY_MCP_URL.'); }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
      throw new Error('UNITY_MCP_URL must be HTTP(S), without credentials, query parameters or fragments.');
    }
  }
  return {
    apiKey: env.OPENAI_API_KEY,
    models: { architect: models.architect, programmer: models.programmer, reviewer: models.reviewer },
    unityProjectPath: env.UNITY_PROJECT_PATH,
    unityMcpUrl: env.UNITY_MCP_URL,
    maxDirectTokens: env.MAX_DIRECT_TOKENS,
    maxDirectTurns: env.MAX_DIRECT_TURNS,
    maxRunTokens: env.MAX_RUN_TOKENS,
    maxModelOutputTokens: env.MAX_MODEL_OUTPUT_TOKENS,
    maxDevIterations: env.MAX_DEV_ITERATIONS,
    maxTurns: { architect: env.MAX_ARCHITECT_TURNS, programmer: env.MAX_PROGRAMMER_TURNS, reviewer: env.MAX_REVIEWER_TURNS },
  };
}
