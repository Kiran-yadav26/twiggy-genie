import { defaultModel, start } from "./start.js";

const app = await start(undefined, defaultModel, 8000).catch((e: Error) => {
  console.error(e.message);
  process.exit(1);
});
console.log(`Twiggy Genie on ${app.url} (MCP at /mcp, model: ${defaultModel().name})`);
let stopping = false;
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    if (stopping) return;
    stopping = true;
    const force = setTimeout(() => process.exit(1), 10_000);
    force.unref();
    void app
      .stop()
      .then(() => process.exit(0))
      .catch((err) => {
        console.error("Shutdown error:", err);
        process.exit(1);
      });
  });
}
