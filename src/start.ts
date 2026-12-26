import type { AddressInfo } from "node:net";
import { config } from "./config.js";
import { createDatabase } from "./db.js";
import { openAiCompatible, withFallback, type Model } from "./genie/llm.js";
import { ruleModel } from "./genie/rules.js";
import { createApp } from "./http/app.js";
import { createServices } from "./services/index.js";

export const defaultModel = (): Model => (config.llm.apiKey ? withFallback(openAiCompatible(), ruleModel()) : ruleModel());

export async function start(port = config.port, getModel: () => Model = defaultModel) {
  const db = await createDatabase();
  const services = createServices(db);
  let selfUrl = "";
  const app = createApp(services, getModel, () => selfUrl, async () => {
    await db.query("SELECT 1");
    return true;
  });
  const server = app.listen(port);
  await new Promise<void>((resolve, reject) => server.once("listening", resolve).once("error", reject));
  selfUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const simulator = setInterval(() => void services.orders.tick().catch(console.error), 1000);
  const cleanup = setInterval(() => void services.auth.cleanupExpired().catch(console.error), 60 * 60 * 1000);
  cleanup.unref();
  return {
    url: selfUrl,
    services,
    db,
    async stop() {
      clearInterval(simulator);
      clearInterval(cleanup);
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await db.close();
    },
  };
}
