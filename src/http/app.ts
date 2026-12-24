import express, { type NextFunction, type Request, type Response } from "express";
import { fileURLToPath } from "node:url";
import { z, ZodError } from "zod";
import { config, TOKEN_TTL_MS } from "../config.js";
import { ALLERGENS, AppError, DIETS } from "../domain/types.js";
import { connectTools, newSession, runTurn, type Session } from "../genie/agent.js";
import type { Model } from "../genie/llm.js";
import { mcpHandler } from "../mcp/server.js";
import { evalProfileSchema, loginSchema, profileUpdateSchema, signupSchema } from "../services/auth.js";
import type { Services } from "../services/index.js";
import type { OrderEvent } from "../services/orders.js";

const COOKIE = "twiggy_token";

function tokenFrom(req: Request): string | undefined {
  const bearer = req.headers.authorization?.match(/^Bearer\s+(\S+)$/i)?.[1];
  return bearer ?? req.headers.cookie?.match(new RegExp(`(?:^|;\\s*)${COOKIE}=([^;]+)`))?.[1];
}

/** Small fixed-window limiter; enough for a single instance. */
function rateLimit(max: number, windowMs = 60_000) {
  const hits = new Map<string, { n: number; reset: number }>();
  return (req: Request, _res: Response, next: NextFunction) => {
    const now = Date.now();
    if (hits.size > 10_000) hits.clear();
    const key = req.ip ?? "";
    const entry = hits.get(key);
    if (!entry || entry.reset < now) hits.set(key, { n: 1, reset: now + windowMs });
    else if (++entry.n > max) throw new AppError("RATE_LIMITED", "Too many requests, try again in a minute", 429);
    next();
  };
}

const list = (v: unknown) => (typeof v === "string" && v ? v.split(",") : undefined);
const num = z.coerce.number().optional();
const searchQuery = z.object({
  query: z.string().optional(), cuisine: z.string().optional(), category: z.enum(["dessert", "light"]).optional(),
  veg_only: z.enum(["true", "false"]).transform((v) => v === "true").optional(), diet: z.enum(DIETS).optional(),
  exclude_allergens: z.preprocess(list, z.array(z.enum(ALLERGENS)).optional()),
  max_price: num, min_rating: num, min_spice: num, max_spice: num, max_eta_minutes: num, limit: num,
  sort_by: z.enum(["rating", "price", "eta", "spice"]).optional(),
});
const cartItem = z.object({
  dish_id: z.string(), quantity: z.number().int().optional(), mode: z.enum(["add", "set"]).optional(),
  replace_cart: z.boolean().optional(),
});

export function createApp(services: Services, getModel: () => Model, selfUrl: () => string) {
  const app = express();
  app.set("trust proxy", 1);
  app.use(express.json({ limit: "100kb" }));
  app.use((_req, res, next) => {
    res.set({
      "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", "X-Frame-Options": "DENY",
      "Content-Security-Policy": "default-src 'self'; style-src 'self'; script-src 'self'; connect-src 'self'",
    });
    next();
  });

  app.all("/mcp", mcpHandler(services));
  app.get("/healthz", (_req, res) => void res.json({ ok: true }));

  const api = express.Router();
  const userId = (res: Response) => res.locals.userId as string;
  const profile = (res: Response) => services.auth.profile(userId(res));
  const auth = async (req: Request, res: Response, next: NextFunction) => {
    const token = tokenFrom(req);
    const id = token ? await services.auth.authenticate(token) : null;
    if (!id) throw new AppError("UNAUTHENTICATED", "Log in first", 401);
    Object.assign(res.locals, { userId: id, token });
    next();
  };
  const startSession = (req: Request, res: Response, token: string) =>
    res.cookie(COOKIE, token, { httpOnly: true, sameSite: "strict", secure: req.secure, maxAge: TOKEN_TTL_MS, path: "/" });

  api.post("/auth/signup", rateLimit(10), async (req, res) => {
    const { userId: id, token } = await services.auth.signup(signupSchema.parse(req.body));
    startSession(req, res, token).status(201).json({ profile: await services.auth.profile(id), token });
  });
  api.post("/auth/login", rateLimit(10), async (req, res) => {
    const { userId: id, token } = await services.auth.login(loginSchema.parse(req.body));
    startSession(req, res, token).json({ profile: await services.auth.profile(id), token });
  });
  api.post("/eval/token", rateLimit(120), async (req, res) => {
    if (!config.evalTokenEnabled) throw new AppError("NOT_FOUND", "Not found", 404);
    const { token } = await services.auth.createEvalUser(evalProfileSchema.parse(req.body ?? {}));
    res.json({ token });
  });

  api.use(auth);
  const sessions = new Map<string, Session>();
  const busy = new Set<string>();

  api.post("/auth/logout", async (_req, res) => {
    await services.auth.revoke(res.locals.token);
    sessions.delete(userId(res));
    res.clearCookie(COOKIE).json({ ok: true });
  });
  api.get("/me", async (_req, res) => void res.json({ profile: await profile(res) }));
  api.put("/me", async (req, res) => {
    const updated = await services.auth.updateProfile(userId(res), profileUpdateSchema.parse(req.body));
    sessions.delete(userId(res));
    res.json({ profile: updated });
  });
  /** A separate token to paste into Claude Desktop, Cursor or MCP Inspector. */
  api.post("/tokens", async (_req, res) => void res.json({ token: await services.auth.issueToken(userId(res)) }));

  api.get("/restaurants", async (req, res) =>
    void res.json(await services.catalog.search(await profile(res), searchQuery.parse(req.query))));
  api.get("/restaurants/:id/menu", async (req, res) =>
    void res.json(await services.catalog.menu(await profile(res), String(req.params.id))));
  api.get("/cart", async (_req, res) => void res.json(await services.carts.get(await profile(res))));
  api.post("/cart/items", async (req, res) =>
    void res.json(await services.carts.add(await profile(res), cartItem.parse(req.body))));
  api.delete("/cart", async (_req, res) => {
    await services.carts.clear(userId(res));
    res.json(await services.carts.get(await profile(res)));
  });
  api.post("/cart/preview", async (req, res) =>
    void res.json(await services.carts.preview(await profile(res),
      z.object({ max_total: z.number().positive().optional() }).parse(req.body ?? {}))));
  api.get("/orders", async (_req, res) => void res.json({ orders: await services.orders.list(userId(res)) }));
  api.get("/orders/:id", async (req, res) => void res.json(await services.orders.get(userId(res), String(req.params.id))));
  api.post("/orders", async (req, res) => {
    const body = z.object({ confirmation_id: z.string(), confirm_high_value: z.boolean().optional() }).parse(req.body);
    res.status(201).json(await services.orders.place(await profile(res), body.confirmation_id, body));
  });
  api.post("/orders/:id/cancel", async (req, res) =>
    void res.json(await services.orders.cancel(userId(res), String(req.params.id))));

  /** Live order status, pushed to the chat. */
  api.get("/events", (_req, res) => {
    res.set({ "Content-Type": "text/event-stream", "Cache-Control": "no-cache", "X-Accel-Buffering": "no" }).flushHeaders();
    res.write(":connected\n\n");
    const id = userId(res);
    const listener = (e: OrderEvent) => {
      if (e.user_id === id) res.write(`data: ${JSON.stringify({ order_id: e.order_id, status: e.status })}\n\n`);
    };
    services.orders.events.on("status", listener);
    const ping = setInterval(() => res.write(":ping\n\n"), 25_000);
    res.on("close", () => {
      clearInterval(ping);
      services.orders.events.off("status", listener);
    });
  });

  api.post("/chat", rateLimit(30), async (req, res) => {
    const { message } = z.object({ message: z.string().trim().min(1).max(1000) }).parse(req.body);
    const id = userId(res);
    if (busy.has(id)) throw new AppError("BUSY", "Still working on your last message", 409);
    busy.add(id);
    res.set({ "Content-Type": "text/event-stream", "Cache-Control": "no-cache", "X-Accel-Buffering": "no" }).flushHeaders();
    const send = (e: object) => void res.write(`data: ${JSON.stringify(e)}\n\n`);
    let tools;
    try {
      const session = sessions.get(id) ?? newSession();
      sessions.set(id, session);
      tools = await connectTools(`${selfUrl()}/mcp`, res.locals.token);
      const context = { profile: await profile(res), usuals: await services.orders.usuals(id) };
      const model = getModel();
      const result = await runTurn({ model, tools, session, context, text: message, emit: send });
      send({ type: "done", model: model.name, usage: result.usage });
    } catch (e) {
      console.error(e);
      sessions.delete(id);
      send({ type: "error", message: "Genie hit a problem talking to the model. Please try again." });
    } finally {
      busy.delete(id);
      await tools?.close();
      res.end();
    }
  });
  api.post("/chat/reset", (_req, res) => {
    sessions.delete(userId(res));
    res.json({ ok: true });
  });

  app.use("/api", api);
  app.use("/api", () => {
    throw new AppError("NOT_FOUND", "Not found", 404);
  });
  app.use(express.static(fileURLToPath(new URL("../../web", import.meta.url))));

  app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (error instanceof ZodError)
      return void res.status(400).json({ error: { code: "BAD_REQUEST", message: error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") } });
    if (error instanceof AppError)
      return void res.status(error.status).json({ error: { code: error.code, message: error.message } });
    const status = (error as any)?.status;
    if (status >= 400 && status < 500) return void res.status(status).json({ error: { code: "BAD_REQUEST", message: "Bad request" } });
    console.error(error);
    res.status(500).json({ error: { code: "INTERNAL", message: "Something went wrong" } });
  });
  return app;
}
