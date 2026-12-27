import type { Express } from "express";
import { config } from "./config.js";
import { createDatabase, lazyDatabase } from "./db.js";
import { AppError } from "./domain/types.js";
import type { Model } from "./genie/llm.js";
import { createApp } from "./http/app.js";
import { createServices } from "./services/index.js";

/**
 * Wires the app for a serverless host, where there is no start-up step, no port and no
 * timer that keeps running: the database connects on first use, and everything a
 * long-lived server does in the background happens while requests are being handled.
 */
export function configureServerless(app: Express, getModel: () => Model): void {
  const db = lazyDatabase(async () => {
    // Every instance has its own memory, so without Postgres accounts and orders would vanish.
    if (!config.databaseUrl && !config.allowEphemeralDb)
      throw new AppError("DATABASE_NOT_CONFIGURED",
        "The database is not set up yet: add DATABASE_URL in the Vercel project settings and redeploy", 503);
    return createDatabase();
  });
  createApp(createServices(db), getModel, () => "", async () => {
    await db.query("SELECT 1");
    return true;
  }, { app, serverless: true });
}
