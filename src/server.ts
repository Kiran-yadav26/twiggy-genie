import express from "express";
import { configureServerless } from "./serverless.js";
import { defaultModel, start } from "./start.js";

// The one Express application. Vercel imports it from this file; locally it listens on PORT.
const app = express();

if (process.env.VERCEL) {
  configureServerless(app, defaultModel);
} else {
  const server = await start(undefined, defaultModel, 8000, app).catch((e: Error) => {
    console.error(e.message);
    process.exit(1);
  });
  console.log(`Twiggy Genie on ${server.url} (MCP at /mcp, model: ${defaultModel().name})`);
  let stopping = false;
  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.on(signal, () => {
      if (stopping) return;
      stopping = true;
      const force = setTimeout(() => process.exit(1), 10_000);
      force.unref();
      void server
        .stop()
        .then(() => process.exit(0))
        .catch((err) => {
          console.error("Shutdown error:", err);
          process.exit(1);
        });
    });
  }
}

export default app;
