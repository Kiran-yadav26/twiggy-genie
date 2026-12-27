import express, { type Express, type NextFunction, type Request, type Response } from "express";
import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { z, ZodError } from "zod";
import { config, TOKEN_TTL_MS } from "../config.js";
import { ALLERGENS, AppError, DIETS } from "../domain/types.js";
import { connectClient, connectTools, runTurn } from "../genie/agent.js";
import type { Model } from "../genie/llm.js";
import { databaseSessions, memorySessions } from "../genie/sessions.js";
import { inProcessTransport, mcpHandler } from "../mcp/server.js";
import { evalProfileSchema, loginSchema, profileUpdateSchema, signupSchema } from "../services/auth.js";
import type { Services } from "../services/index.js";
import type { OrderEvent } from "../services/orders.js";

const COOKIE = "twiggy_token";

function tokenFrom(req: Request): string | undefined {
  const bearer = req.headers.authorization?.match(/^Bearer\s+(\S+)$/i)?.[1];
  return bearer ?? req.headers.cookie?.match(new RegExp(`(?:^|;\\s*)${COOKIE}=([^;]+)`))?.[1];
}

/** Small fixed-window limiter; enough for a single instance. */
function rateLimit(max: number, key: (req: Request) => string = (req) => req.ip ?? "", windowMs = 60_000) {
  const hits = new Map<string, { n: number; reset: number }>();
  return (req: Request, _res: Response, next: NextFunction) => {
    const now = Date.now();
    if (hits.size > 10_000) {
      for (const [k, v] of hits) if (v.reset < now) hits.delete(k);
      if (hits.size > 10_000) {
        const oldest = hits.keys().next().value;
        if (oldest !== undefined) hits.delete(oldest);
      }
    }
    const id = key(req);
    const entry = hits.get(id);
    if (!entry || entry.reset < now) hits.set(id, { n: 1, reset: now + windowMs });
    else if (++entry.n > max * config.rateLimitScale) throw new AppError("RATE_LIMITED", "Too many requests, try again in a minute", 429);
    next();
  };
}

const emptyToUndef = (v: unknown) => (typeof v === "string" && v.trim() === "" ? undefined : v);
const list = (v: unknown) =>
  typeof v === "string" && v.trim()
    ? v.split(",").map((s) => s.trim()).filter(Boolean)
    : undefined;
const numOpt = (schema: z.ZodNumber) => z.preprocess(emptyToUndef, z.coerce.number().pipe(schema).optional());
const searchQuery = z.object({
  query: z.preprocess(emptyToUndef, z.string().max(100).optional()),
  cuisine: z.preprocess(emptyToUndef, z.string().max(40).optional()),
  category: z.preprocess(emptyToUndef, z.enum(["dessert", "light"]).optional()),
  veg_only: z.preprocess(emptyToUndef, z.enum(["true", "false"]).transform((v) => v === "true").optional()),
  diet: z.preprocess(emptyToUndef, z.enum(DIETS).optional()),
  exclude_allergens: z.preprocess(list, z.array(z.enum(ALLERGENS)).max(ALLERGENS.length).optional()),
  max_price: numOpt(z.number().finite().positive().max(1_000_000)),
  min_rating: numOpt(z.number().finite().min(0).max(5)),
  min_spice: numOpt(z.number().int().min(0).max(5)),
  max_spice: numOpt(z.number().int().min(0).max(5)),
  max_eta_minutes: numOpt(z.number().finite().positive().max(1000)),
  limit: numOpt(z.number().int().min(1).max(50)),
  sort_by: z.preprocess(emptyToUndef, z.enum(["rating", "price", "eta", "spice"]).optional()),
});
const menuQuery = z.object({
  diet: z.preprocess(emptyToUndef, z.enum(DIETS).optional()),
  exclude_allergens: z.preprocess(list, z.array(z.enum(ALLERGENS)).max(ALLERGENS.length).optional()),
});
const cartItem = z.object({
  dish_id: z.string().min(1).max(40),
  quantity: z.number().int().optional(),
  mode: z.enum(["add", "set"]).optional(),
  replace_cart: z.boolean().optional(),
});

/** Shorter than the host's function limit; the browser's EventSource reconnects. */
const SERVERLESS_STREAM_MS = 240_000;

export interface AppOptions {
  /** The Express instance to configure, when the entry point owns it. */
  app?: Express;
  /** No port, timers or shared memory: see serverless.ts. */
  serverless?: boolean;
}

export function createApp(
  services: Services,
  getModel: () => Model,
  selfUrl: () => string,
  healthCheck?: () => Promise<boolean>,
  { app = express(), serverless = false }: AppOptions = {},
) {
  app.disable("x-powered-by");
  // Only behind a known proxy: otherwise X-Forwarded-For would let a client pick its own IP.
  app.set("trust proxy", config.trustProxy);
  app.use(express.json({ limit: "100kb" }));
  app.use((_req, res, next) => {
    res.set({
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      "X-Frame-Options": "DENY",
      "Permissions-Policy": "microphone=(self)",
      "Content-Security-Policy":
        "default-src 'self'; style-src 'self'; script-src 'self'; connect-src 'self'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'",
    });
    next();
  });

  if (serverless) {
    // Nothing runs between requests, so orders are moved along whenever someone asks for anything.
    let lastTick = 0;
    let lastCleanup = 0;
    app.use(["/api", "/mcp"], async (_req, _res, next) => {
      const now = Date.now();
      try {
        if (now - lastTick >= 1000) {
          lastTick = now;
          await services.orders.tick();
        }
        if (now - lastCleanup >= 60 * 60 * 1000) {
          lastCleanup = now;
          await services.auth.cleanupExpired();
        }
      } catch (e) {
        console.error("Background step failed:", (e as Error).message); // the request itself decides what to report
      }
      next();
    });
  }

  app.all("/mcp", rateLimit(600), mcpHandler(services));
  app.get("/healthz", async (_req, res) => {
    if (healthCheck) {
      try {
        const ok = await healthCheck();
        if (!ok) return void res.status(503).json({ ok: false });
      } catch (e) {
        console.error("Health check failed:", (e as Error).message);
        return void res.status(503).json({ ok: false });
      }
    }
    res.json({ ok: true });
  });

  const api = express.Router();
  api.use(rateLimit(300));
  const userId = (res: Response) => res.locals.userId as string;
  const profile = (res: Response) => services.auth.profile(userId(res));
  const auth = async (req: Request, res: Response, next: NextFunction) => {
    const token = tokenFrom(req);
    const id = token ? await services.auth.authenticate(token) : null;
    if (!id) throw new AppError("UNAUTHENTICATED", "Log in first", 401);
    Object.assign(res.locals, { userId: id, token });
    next();
  };
  const cookieOpts = (req: Request) => ({
    httpOnly: true,
    sameSite: "strict" as const,
    secure: req.secure,
    path: "/",
  });
  const startSession = (req: Request, res: Response, token: string) =>
    res.cookie(COOKIE, token, { ...cookieOpts(req), maxAge: TOKEN_TTL_MS });

  api.post("/auth/signup", rateLimit(10), async (req, res) => {
    const { userId: id, token } = await services.auth.signup(signupSchema.parse(req.body));
    startSession(req, res, token).status(201).json({ profile: await services.auth.profile(id), token });
  });
  const perAccount = rateLimit(10, (req) => String(req.body?.email ?? "").trim().toLowerCase());
  api.post("/auth/login", rateLimit(30), perAccount, async (req, res) => {
    const { userId: id, token } = await services.auth.login(loginSchema.parse(req.body));
    startSession(req, res, token).json({ profile: await services.auth.profile(id), token });
  });
  api.post("/eval/token", rateLimit(120), async (req, res) => {
    if (!config.evalTokenEnabled) throw new AppError("NOT_FOUND", "Not found", 404);
    const { token } = await services.auth.createEvalUser(evalProfileSchema.parse(req.body ?? {}));
    res.json({ token });
  });

  /** Lets the page ask "am I logged in?" without a 401 on every first visit. */
  api.get("/session", async (req, res) => {
    const token = tokenFrom(req);
    const id = token ? await services.auth.authenticate(token) : null;
    res.json({ profile: id ? await services.auth.profile(id) : null });
  });

  api.use(auth);
  const sessions = serverless ? databaseSessions(services.db) : memorySessions();
  const busy = new Set<string>();

  api.post("/auth/logout", async (req, res) => {
    await services.auth.revoke(res.locals.token);
    await sessions.delete(userId(res));
    res.clearCookie(COOKIE, cookieOpts(req)).json({ ok: true });
  });
  api.get("/me", async (_req, res) => void res.json({ profile: await profile(res) }));
  api.put("/me", async (req, res) => {
    const updated = await services.auth.updateProfile(userId(res), profileUpdateSchema.parse(req.body));
    await sessions.delete(userId(res));
    res.json({ profile: updated });
  });
  /** A separate token to paste into Claude Desktop, Cursor or MCP Inspector. */
  api.post("/tokens", rateLimit(20), async (_req, res) => void res.json({ token: await services.auth.issueToken(userId(res)) }));

  api.get("/restaurants", async (req, res) =>
    void res.json(await services.catalog.search(await profile(res), searchQuery.parse(req.query))));
  api.get("/restaurants/:id/menu", async (req, res) =>
    void res.json(await services.catalog.menu(await profile(res), String(req.params.id), menuQuery.parse(req.query))));
  api.get("/cart", async (_req, res) => void res.json(await services.carts.get(await profile(res))));
  api.post("/cart/items", async (req, res) =>
    void res.json(await services.carts.add(await profile(res), cartItem.parse(req.body))));
  api.delete("/cart", async (_req, res) => {
    await services.carts.clear(userId(res));
    res.json(await services.carts.get(await profile(res)));
  });
  api.post("/cart/preview", async (req, res) =>
    void res.json(await services.carts.preview(await profile(res),
      z.object({ max_total: z.number().finite().positive().max(1_000_000).optional() }).parse(req.body ?? {}))));
  api.get("/orders", async (_req, res) => void res.json({ orders: await services.orders.list(userId(res)) }));
  api.get("/orders/:id", async (req, res) => void res.json(await services.orders.get(userId(res), String(req.params.id))));
  api.post("/orders", rateLimit(30), async (req, res) => {
    const body = z.object({ confirmation_id: z.string().min(1).max(100), confirm_high_value: z.boolean().optional() }).parse(req.body);
    res.status(201).json(await services.orders.place(await profile(res), body.confirmation_id, body));
  });
  api.post("/orders/:id/cancel", async (req, res) =>
    void res.json(await services.orders.cancel(userId(res), String(req.params.id))));

  /** Live order status, pushed to the chat. */
  api.get("/events", (_req, res) => {
    res.set({ "Content-Type": "text/event-stream", "Cache-Control": "no-cache", "X-Accel-Buffering": "no" }).flushHeaders();
    res.write(":connected\n\n");
    const id = userId(res);
    const send = (order_id: string, status: string) => {
      if (!res.writableEnded) res.write(`data: ${JSON.stringify({ order_id, status })}\n\n`);
    };
    const stop = serverless ? pollOrders(id, send, () => res.end()) : listenForOrders(id, send);
    const ping = setInterval(() => {
      if (!res.writableEnded) res.write(":ping\n\n");
    }, 25_000);
    const cleanup = () => {
      clearInterval(ping);
      stop();
    };
    res.on("close", cleanup);
    res.on("error", cleanup);
  });

  function listenForOrders(userId: string, send: (orderId: string, status: string) => void) {
    const listener = (e: OrderEvent) => {
      if (e.user_id === userId) send(e.order_id, e.status);
    };
    services.orders.events.on("status", listener);
    return () => void services.orders.events.off("status", listener);
  }

  /** The change may be made by another instance, so look in the database. */
  function pollOrders(userId: string, send: (orderId: string, status: string) => void, end: () => void) {
    let known: Map<string, string> | undefined;
    let stopped = false;
    let timer: NodeJS.Timeout;
    const started = Date.now();
    const poll = async () => {
      try {
        await services.orders.tick();
        const orders = await services.orders.list(userId);
        for (const o of orders)
          if (known && (known.get(o.order_id) ?? "PLACED") !== o.status) send(o.order_id, o.status);
        known = new Map(orders.map((o) => [o.order_id, o.status]));
      } catch (e) {
        console.error("Order status check failed:", (e as Error).message);
      }
      if (stopped) return;
      if (Date.now() - started > SERVERLESS_STREAM_MS) return end();
      timer = setTimeout(poll, 2000);
    };
    void poll();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }

  api.post("/chat", rateLimit(30), async (req, res) => {
    const { message } = z.object({ message: z.string().trim().min(1).max(1000) }).parse(req.body);
    const id = userId(res);
    if (busy.has(id)) throw new AppError("BUSY", "Still working on your last message", 409);
    busy.add(id);
    res.set({ "Content-Type": "text/event-stream", "Cache-Control": "no-cache", "X-Accel-Buffering": "no" }).flushHeaders();
    let closed = false;
    res.on("close", () => {
      closed = true;
    });
    const send = (e: object) => {
      if (!closed && !res.writableEnded) res.write(`data: ${JSON.stringify(e)}\n\n`);
    };
    let tools;
    try {
      const session = await sessions.load(id);
      tools = serverless
        ? await connectClient(await inProcessTransport(services, res.locals.token))
        : await connectTools(`${selfUrl()}/mcp`, res.locals.token);
      const context = { profile: await profile(res), usuals: await services.orders.usuals(id) };
      const model = getModel();
      const result = await runTurn({ model, tools, session, context, text: message, emit: send });
      await sessions.save(id, session); // before "done", which lets the user send the next message
      send({ type: "done", model: model.name, usage: result.usage });
    } catch (e) {
      console.error(e);
      await sessions.delete(id).catch(console.error);
      send({ type: "error", message: "Genie hit a problem talking to the model. Please try again." });
    } finally {
      busy.delete(id);
      await tools?.close();
      if (!res.writableEnded) res.end();
    }
  });
  api.post("/chat/reset", async (_req, res) => {
    await sessions.delete(userId(res));
    await services.carts.clearConstraints(userId(res));
    res.json({ ok: true });
  });

  app.use("/api", api);
  app.use("/api", () => {
    throw new AppError("NOT_FOUND", "Not found", 404);
  });
  // Explicit routes rather than express.static, which Vercel ignores; this way the page
  // is served with the same security headers everywhere.
  const webDir = fileURLToPath(new URL("../../web/", import.meta.url));
  for (const file of readdirSync(webDir))
    app.get(file === "index.html" ? ["/", "/index.html"] : `/${file}`, (_req, res) => res.sendFile(file, { root: webDir }));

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
