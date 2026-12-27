// Serverless hosting (Vercel): two instances that share only the database, no port for the
// agent to call, and no timers. Requests alternate between the instances.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import { createDatabase, lazyDatabase, type Database } from "../src/db.js";
import { ruleModel } from "../src/genie/rules.js";
import { createApp } from "../src/http/app.js";
import { createServices } from "../src/services/index.js";

let db: Database;
const servers: Server[] = [];
const urls: string[] = [];

before(async () => {
  db = await createDatabase();
  for (let i = 0; i < 2; i++) {
    const app = express();
    createApp(createServices(db), ruleModel, () => "", undefined, { app, serverless: true });
    const server = app.listen(0);
    await new Promise((r) => server.once("listening", r));
    servers.push(server);
    urls.push(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  }
});
after(async () => {
  for (const s of servers) {
    s.closeAllConnections();
    s.close();
  }
  await db.close();
});

test("preview on one instance, yes on the other, and the order moves without a timer", async () => {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  const post = (i: number, path: string, body: object) =>
    fetch(urls[i] + path, { method: "POST", headers, body: JSON.stringify(body) });

  const signup = await post(0, "/api/auth/signup", {
    email: `serverless-${Date.now()}@example.com`, password: "password-123", name: "Asha",
    address: "12 MG Road", city: "Bengaluru", diet: "veg", allergens: [],
  });
  assert.equal(signup.status, 201);
  headers.Authorization = `Bearer ${((await signup.json()) as { token: string }).token}`;

  const preview = await (await post(0, "/api/chat", { message: "masala dosa" })).text();
  assert.match(preview, /Reply \\"yes\\"/);
  const placed = await (await post(1, "/api/chat", { message: "yes" })).text();
  assert.match(placed, /Order placed/);

  await db.query("UPDATE orders SET placed_at = now() - interval '1 minute'");
  await new Promise((r) => setTimeout(r, 1100)); // orders are advanced at most once a second
  const { orders } = (await (await fetch(`${urls[0]}/api/orders`, { headers })).json()) as { orders: { status: string }[] };
  assert.notEqual(orders[0].status, "PLACED");
});

test("the website is served by the app itself", async () => {
  for (const path of ["/", "/app.js", "/style.css", "/favicon.svg"]) {
    const res = await fetch(urls[0] + path);
    assert.equal(res.status, 200, path);
    assert.match(res.headers.get("content-security-policy") ?? "", /default-src 'self'/);
  }
});

test("a failed database connection is retried by the next request", async () => {
  let attempts = 0;
  const lazy = lazyDatabase(async () => {
    if (++attempts === 1) throw new Error("not yet");
    return db;
  });
  await assert.rejects(lazy.query("SELECT 1"), /not yet/);
  assert.equal((await lazy.query("SELECT 1 AS ok"))[0].ok, 1);
});
