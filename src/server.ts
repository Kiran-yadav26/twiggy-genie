import { defaultModel, start } from "./start.js";

const app = await start();
console.log(`Twiggy Genie on ${app.url} (MCP at /mcp, model: ${defaultModel().name})`);
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => void app.stop().then(() => process.exit(0)));
