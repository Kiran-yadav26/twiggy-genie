export const config = {
  port: Number(process.env.PORT || 3000),
  databaseUrl: process.env.DATABASE_URL || "",
  pgliteDir: process.env.PGLITE_DIR || "",
  llm: {
    baseUrl: (process.env.LLM_BASE_URL || "https://generativelanguage.googleapis.com/v1beta/openai").replace(/\/$/, ""),
    apiKey: process.env.LLM_API_KEY || "",
    model: process.env.LLM_MODEL || "gemini-3.5-flash-lite",
    priceIn: Number(process.env.LLM_PRICE_IN || 0),
    priceOut: Number(process.env.LLM_PRICE_OUT || 0),
  },
  enforceHours: process.env.ENFORCE_HOURS === "true",
  simSpeed: Number(process.env.SIM_SPEED || 1),
  evalTokenEnabled: process.env.EVAL_TOKEN_ENABLED !== "false",
};

/** Orders above this total need a second, explicit confirmation. */
export const HIGH_VALUE_LIMIT = 2000;
export const CONFIRMATION_TTL_MS = 5 * 60 * 1000;
export const TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;
