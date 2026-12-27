import type { Express } from "express";
import type { AddressInfo } from "node:net";
import { assertProductionStorage, config } from "./config.js";
import { createDatabase } from "./db.js";
import { openAiCompatible, withFallback, type Model } from "./genie/llm.js";
import { ruleModel } from "./genie/rules.js";
import { createApp } from "./http/app.js";
import { createServices } from "./services/index.js";

export const defaultModel = (): Model => (config.llm.apiKey ? withFallback(openAiCompatible(), ruleModel()) : ruleModel());

export async function start(port = config.port, getModel: () => Model = defaultModel, graceMs = 100, instance?: Express) {
  assertProductionStorage(process.env);
  const db = await createDatabase();
  const services = createServices(db);
  let selfUrl = "";
  const app = createApp(services, getModel, () => selfUrl, async () => {
    await db.query("SELECT 1");
    return true;
  }, { app: instance });
  const server = app.listen(port);
  await new Promise<void>((resolve, reject) => server.once("listening", resolve).once("error", reject));
  selfUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  let tick: Promise<unknown> | undefined;
  const simulator = setInterval(() => {
    tick ??= services.orders.tick().catch(console.error).finally(() => (tick = undefined));
  }, 1000);
  const cleanup = setInterval(() => void services.auth.cleanupExpired().catch(console.error), 60 * 60 * 1000);
  cleanup.unref();
  return {
    url: selfUrl,
    services,
    db,
    async stop() {
      clearInterval(simulator);
      clearInterval(cleanup);
      const closed = new Promise((r) => server.close(r));
      server.closeIdleConnections();
      // Let in-flight requests finish; long-lived event streams are cut after a short grace period.
      const force = setTimeout(() => server.closeAllConnections(), graceMs);
      await closed;
      clearTimeout(force);
      await tick; // a step still running needs the database
      await db.close();
    },
  };
}
