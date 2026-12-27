import { z } from "zod";

const boolFlag = (defaultValue: boolean) =>
  z
    .string()
    .optional()
    .transform((v, ctx) => {
      if (v === undefined || v === "") return defaultValue;
      const lower = v.toLowerCase();
      if (lower === "true") return true;
      if (lower === "false") return false;
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'must be "true" or "false"' });
      return z.NEVER;
    });

const numericEnv = (fallback: number, opts: { int?: boolean; min?: number; max?: number; gt?: number }) =>
  z
    .string()
    .optional()
    .transform((v, ctx) => {
      if (v === undefined || v.trim() === "") return fallback;
      const n = Number(v);
      if (!Number.isFinite(n)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: "must be a finite number" });
        return z.NEVER;
      }
      if (opts.int && !Number.isInteger(n)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: "must be an integer" });
        return z.NEVER;
      }
      if (opts.gt !== undefined && n <= opts.gt) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: `must be greater than ${opts.gt}` });
        return z.NEVER;
      }
      if (opts.min !== undefined && n < opts.min) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: `must be at least ${opts.min}` });
        return z.NEVER;
      }
      if (opts.max !== undefined && n > opts.max) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: `must be at most ${opts.max}` });
        return z.NEVER;
      }
      return n;
    });

const DEFAULT_LLM_BASE_URL = "https://generativelanguage.googleapis.com/v1beta/openai";

const envSchema = z.object({
  NODE_ENV: z.string().optional().default("development"),
  PORT: numericEnv(3000, { int: true, min: 1, max: 65535 }),
  DATABASE_URL: z
    .string()
    .optional()
    .default("")
    .transform((v) => v.trim())
    .refine(
      (v) => v === "" || /^postgres(ql)?:\/\/.+/i.test(v),
      "must be empty or a valid postgres:// / postgresql:// URL",
    ),
  PGLITE_DIR: z.string().optional().default(""),
  LLM_BASE_URL: z
    .string()
    .optional()
    .transform((v) => (v && v.trim() ? v.trim().replace(/\/+$/, "") : DEFAULT_LLM_BASE_URL))
    .refine((v) => /^https?:\/\/.+/i.test(v), "must be a valid http:// or https:// URL"),
  LLM_API_KEY: z.string().optional().default(""),
  LLM_MODEL: z
    .string()
    .optional()
    .transform((v) => (v && v.trim() ? v.trim() : "gemini-3.5-flash-lite")),
  LLM_PRICE_IN: numericEnv(0, { min: 0 }),
  LLM_PRICE_OUT: numericEnv(0, { min: 0 }),
  ENFORCE_HOURS: boolFlag(false),
  SIM_SPEED: numericEnv(1, { gt: 0, max: 10000 }),
  EVAL_TOKEN_ENABLED: z.string().optional(),
  ALLOW_EPHEMERAL_DB: boolFlag(false),
  LLM_MAX_RETRIES: numericEnv(1, { int: true, min: 0, max: 6 }),
  RATE_LIMIT_SCALE: numericEnv(1, { gt: 0, max: 1000 }),
  TRUST_PROXY: numericEnv(-1, { int: true, min: 0, max: 5 }),
});

export function parseEnv(env: Record<string, string | undefined>) {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    // Only include variable names and validation reasons, never raw values (which may contain secrets).
    const detail = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    throw new Error(`Invalid environment configuration: ${detail}`);
  }
  const e = parsed.data;
  const isProd = e.NODE_ENV === "production";
  const evalRaw = e.EVAL_TOKEN_ENABLED?.trim().toLowerCase();
  let evalTokenEnabled: boolean;
  if (!evalRaw) evalTokenEnabled = !isProd;
  else if (evalRaw === "true") evalTokenEnabled = true;
  else if (evalRaw === "false") evalTokenEnabled = false;
  else throw new Error('Invalid environment configuration: EVAL_TOKEN_ENABLED: must be "true" or "false"');

  return {
    nodeEnv: e.NODE_ENV,
    isProduction: isProd,
    port: e.PORT,
    databaseUrl: e.DATABASE_URL,
    pgliteDir: e.PGLITE_DIR,
    llm: {
      baseUrl: e.LLM_BASE_URL,
      apiKey: e.LLM_API_KEY,
      model: e.LLM_MODEL,
      priceIn: e.LLM_PRICE_IN,
      priceOut: e.LLM_PRICE_OUT,
      maxRetries: e.LLM_MAX_RETRIES,
    },
    enforceHours: e.ENFORCE_HOURS,
    simSpeed: e.SIM_SPEED,
    evalTokenEnabled,
    allowEphemeralDb: e.ALLOW_EPHEMERAL_DB,
    // Vercel always puts its own proxy in front and overwrites X-Forwarded-For.
    trustProxy: e.TRUST_PROXY >= 0 ? e.TRUST_PROXY : env.VERCEL ? 1 : 0,
    rateLimitScale: e.RATE_LIMIT_SCALE,
  };
}

/** Called at server start: a production deploy must not silently keep its data in memory. */
export function assertProductionStorage(env: Record<string, string | undefined>) {
  const c = parseEnv(env);
  if (c.isProduction && !c.databaseUrl && !c.pgliteDir && !c.allowEphemeralDb)
    throw new Error("Invalid environment configuration: set DATABASE_URL in production (or ALLOW_EPHEMERAL_DB=true for a throwaway demo)");
}

export const config = parseEnv(process.env);

/** Orders above this total need a second, explicit confirmation. */
export const HIGH_VALUE_LIMIT = 2000;
export const CONFIRMATION_TTL_MS = 5 * 60 * 1000;
export const TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;
