import { connectTools } from "../src/genie/agent.js";
import { ruleModel } from "../src/genie/rules.js";
import type { Model } from "../src/genie/llm.js";
import { start } from "../src/start.js";

export type App = Awaited<ReturnType<typeof start>>;
export const startApp = (model: () => Model = ruleModel) => start(0, model);

export async function newUser(app: App, profile: object = {}) {
  const res = await fetch(`${app.url}/api/eval/token`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 500, ...profile }),
  });
  const { token } = (await res.json()) as { token: string };
  const userId = (await app.services.auth.authenticate(token))!;
  const client = await connectTools(`${app.url}/mcp`, token);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r: any = await client.callTool({ name, arguments: args });
    let data: any = r.structuredContent;
    if (!data) {
      try { data = JSON.parse(r.content[0].text); } catch { data = { error: { code: "BAD_ARGUMENTS", message: r.content[0].text } }; }
    }
    return { ok: !r.isError, data };
  };
  return { token, userId, client, call, profile: () => app.services.auth.profile(userId) };
}

/** A safe, open dish in the city whose name matches. */
export async function findDish(app: App, city: string, name: string) {
  const [d] = await app.db.query<any>(
    `SELECT d.* FROM dishes d JOIN restaurants r ON r.id=d.restaurant_id
     WHERE r.city=$1 AND r.is_open AND d.name ILIKE $2 ORDER BY d.price DESC, d.id LIMIT 1`, [city, `%${name}%`]);
  return d;
}
