import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { parseEnv } from "../src/config.js";
import { newSession, runTurn } from "../src/genie/agent.js";
import { statedAllergens, statedBudget, statedDiet } from "../src/genie/constraints.js";
import { withFallback, type Completion, type Model } from "../src/genie/llm.js";
import { ruleModel } from "../src/genie/rules.js";
import { normalize } from "../src/genie/text.js";
import { findDish, newUser, startApp, type App } from "./helpers.js";

let app: App;
before(async () => (app = await startApp()));
after(() => app.stop());

const json = (body: object, headers: Record<string, string> = {}) => ({
  method: "POST",
  headers: { "Content-Type": "application/json", ...headers },
  body: JSON.stringify(body),
});

test("parseEnv validates environment variables and disables eval token in production", () => {
  const dev = parseEnv({});
  assert.equal(dev.port, 3000);
  assert.equal(dev.simSpeed, 1);
  assert.equal(dev.evalTokenEnabled, true);

  const prod = parseEnv({ NODE_ENV: "production" });
  assert.equal(prod.isProduction, true);
  assert.equal(prod.evalTokenEnabled, false);

  const prodOverride = parseEnv({ NODE_ENV: "production", EVAL_TOKEN_ENABLED: "true" });
  assert.equal(prodOverride.evalTokenEnabled, true);

  assert.throws(() => parseEnv({ PORT: "abc" }), /PORT/);
  assert.throws(() => parseEnv({ PORT: "0" }), /PORT/);
  assert.throws(() => parseEnv({ PORT: "70000" }), /PORT/);
  assert.throws(() => parseEnv({ SIM_SPEED: "0" }), /SIM_SPEED/);
  assert.throws(() => parseEnv({ SIM_SPEED: "-2" }), /SIM_SPEED/);
  assert.throws(() => parseEnv({ SIM_SPEED: "fast" }), /SIM_SPEED/);
  assert.throws(() => parseEnv({ DATABASE_URL: "http://example.com/db" }), /DATABASE_URL/);
  assert.throws(() => parseEnv({ LLM_BASE_URL: "ftp://example.com" }), /LLM_BASE_URL/);
  assert.throws(() => parseEnv({ LLM_PRICE_IN: "-1" }), /LLM_PRICE_IN/);
  assert.throws(() => parseEnv({ EVAL_TOKEN_ENABLED: "maybe" }), /EVAL_TOKEN_ENABLED/);

  const validDb = parseEnv({ DATABASE_URL: "postgresql://user:pass@localhost:5432/twiggy" });
  assert.equal(validDb.databaseUrl, "postgresql://user:pass@localhost:5432/twiggy");
});

test("healthz and security headers are set properly", async () => {
  const res = await fetch(`${app.url}/healthz`);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });
  assert.equal(res.headers.get("x-powered-by"), null);
  assert.equal(res.headers.get("x-content-type-options"), "nosniff");
  assert.equal(res.headers.get("x-frame-options"), "DENY");
  assert.equal(res.headers.get("referrer-policy"), "no-referrer");
  assert.match(res.headers.get("permissions-policy") ?? "", /microphone=\(self\)/);
  assert.match(res.headers.get("content-security-policy") ?? "", /frame-ancestors 'none'/);
});

test("search query validates bounds and accepts empty filter strings", async () => {
  const user = await newUser(app, { city: "Bengaluru" });
  const auth = { Authorization: `Bearer ${user.token}` };

  for (const bad of ["max_price=abc", "max_price=-10", "limit=-1", "limit=999", "min_rating=6", "min_spice=9"]) {
    const res = await fetch(`${app.url}/api/restaurants?${bad}`, { headers: auth });
    assert.equal(res.status, 400, `expected 400 for ${bad}`);
  }

  const emptyFilters = await fetch(`${app.url}/api/restaurants?query=&cuisine=&max_price=&sort_by=rating`, {
    headers: auth,
  });
  assert.equal(emptyFilters.status, 200);
  const data: any = await emptyFilters.json();
  assert.ok(data.restaurants.length > 0);

  const menuRes = await fetch(`${app.url}/api/restaurants/R001/menu?diet=jain&exclude_allergens=dairy`, {
    headers: auth,
  });
  assert.equal(menuRes.status, 200);
  const menu: any = await menuRes.json();
  for (const d of menu.items) {
    assert.equal(d.veg_type, "veg");
    assert.equal(d.jain_friendly, true);
    assert.ok(!d.allergens.includes("dairy"));
  }
});

test("profile update, logout token revocation, and login validation work end-to-end", async () => {
  const account = {
    email: "security-test@example.com",
    password: "secure-password-123",
    name: "Kiran",
    address: "100 Indiranagar",
    city: "Bengaluru",
    diet: "nonveg",
    allergens: [],
    budget: 500,
  };
  const signup = await fetch(`${app.url}/api/auth/signup`, json(account));
  assert.equal(signup.status, 201);
  const { token } = (await signup.json()) as { token: string };
  const auth = { Authorization: `Bearer ${token}` };

  const updated = await fetch(`${app.url}/api/me`, {
    method: "PUT",
    headers: { "Content-Type": "application/json", ...auth },
    body: JSON.stringify({
      name: "Kiran Updated",
      address: "200 Koramangala",
      city: "Chennai",
      diet: "veg",
      allergens: ["peanut"],
      budget: 350,
    }),
  });
  assert.equal(updated.status, 200);
  const updatedJson: any = await updated.json();
  assert.equal(updatedJson.profile.city, "Chennai");
  assert.equal(updatedJson.profile.diet, "veg");

  const logout = await fetch(`${app.url}/api/auth/logout`, { method: "POST", headers: auth });
  assert.equal(logout.status, 200);
  assert.equal((await fetch(`${app.url}/api/me`, { headers: auth })).status, 401);
  assert.equal((await fetch(`${app.url}/mcp`, json({}, auth))).status, 401);
});

test("expired MCP token and invalid MCP arguments are rejected", async () => {
  const user = await newUser(app);
  const expired = await app.services.auth.issueToken(user.userId);
  await app.db.query("UPDATE tokens SET expires_at = now() - interval '1 hour'");

  const res = await fetch(`${app.url}/mcp`, json({}, { Authorization: `Bearer ${expired}` }));
  assert.equal(res.status, 401);

  const fresh = await newUser(app);
  const negQty = await fresh.call("add_to_cart", { dish_id: "D0001", quantity: -3 });
  assert.equal(negQty.ok, false);
  const emptyDish = await fresh.call("add_to_cart", { dish_id: "" });
  assert.equal(emptyDish.ok, false);
  const badOrder = await fresh.call("place_order", { confirmation_id: "" });
  assert.equal(badOrder.ok, false);
});

test("expanded Hindi/Hinglish constraints and budget lifting work", () => {
  assert.equal(statedBudget("400 rs se kam"), 400);
  assert.equal(statedBudget("₹350 tak"), 350);
  assert.equal(statedBudget("no budget"), null);
  assert.equal(statedBudget("budget hata do"), null);
  assert.equal(statedDiet("मैं शाकाहारी हूँ"), "veg");
  assert.equal(statedDiet("no non-veg please"), "veg");
  assert.deepEqual(statedAllergens("मुझे पीनट से एलर्जी है"), ["peanut"]);
  assert.match(normalize("मेरा ऑर्डर ट्रैक करो"), /my order track/);
  assert.match(normalize("मेरा ऑर्डर रद्द करो"), /my order cancel/);
});

test("guard keeps stricter model diet and handles malformed tool arguments gracefully", async () => {
  const user = await newUser(app, { city: "Bengaluru", diet: "nonveg" });
  const model: Model = {
    name: "malformed-then-jain",
    async complete(messages, _tools, onText): Promise<Completion> {
      const done = messages.filter((m) => m.role === "tool").length;
      if (done === 0) {
        return {
          content: "",
          toolCalls: [
            { id: "bad1", type: "function", function: { name: "search_restaurants", arguments: "not-json" } },
            { id: "bad2", type: "function", function: { name: "search_restaurants", arguments: "[1,2,3]" } },
          ],
          usage: { input: 0, output: 0 },
        };
      }
      if (done === 2) {
        return {
          content: "",
          toolCalls: [
            { id: "jain1", type: "function", function: { name: "get_menu", arguments: JSON.stringify({ restaurant_id: "R001", diet: "jain" }) } },
          ],
          usage: { input: 0, output: 0 },
        };
      }
      onText("Checked safely.");
      return { content: "Checked safely.", toolCalls: [], usage: { input: 0, output: 0 } };
    },
  };

  const session = newSession();
  const result = await runTurn({
    model,
    tools: user.client,
    session,
    context: { profile: await user.profile(), usuals: [] },
    text: "only veg food please",
  });
  assert.equal(result.reply, "Checked safely.");
  const menuCall = result.toolCalls.find((t) => t.name === "get_menu");
  assert.ok(menuCall?.ok);
  assert.equal(menuCall?.args.diet, "jain", "must keep stricter jain diet over session veg");
});

test("withFallback separates partial streamed output when primary fails mid-stream", async () => {
  const user = await newUser(app, { city: "Chennai" });
  const partialFail: Model = {
    name: "partial-fail",
    async complete(_messages, _tools, onText) {
      onText("Checking...");
      throw new Error("stream cut off");
    },
  };
  const result = await runTurn({
    model: withFallback(partialFail, ruleModel()),
    tools: user.client,
    session: newSession(),
    context: { profile: await user.profile(), usuals: [] },
    text: "masala dosa",
  });
  assert.match(result.reply, /^Checking\.\.\.\n\n/);
  assert.match(result.reply, /Reply "yes"/);
});

test("cart warns if a newly added restriction conflicts with an existing item", async () => {
  const user = await newUser(app, { city: "Bengaluru", diet: "nonveg" });
  const paneer = await findDish(app, "Bengaluru", "Paneer");
  assert.ok(paneer);
  const first = await user.call("add_to_cart", { dish_id: paneer.id });
  assert.equal(first.ok, true);
  const dairyFree = await app.db.query<any>(
    "SELECT id FROM dishes WHERE restaurant_id=$1 AND NOT (allergens ? 'dairy') AND veg_type='veg' AND id<>$2 LIMIT 1",
    [paneer.restaurant_id, paneer.id],
  );
  if (dairyFree.length) {
    const second = await user.call("add_to_cart", { dish_id: dairyFree[0].id, exclude_allergens: ["dairy"] });
    assert.equal(second.ok, true);
    assert.ok(second.data.warnings.some((w: string) => /blocked.*dairy/i.test(w)));
    assert.equal((await user.call("preview_order")).data.error.code, "UNSAFE_DISH");
  }
});

test("login rate limiting returns 429 after too many attempts", async () => {
  let saw429 = false;
  for (let i = 0; i < 15; i++) {
    const res = await fetch(`${app.url}/api/auth/login`, json({ email: "nobody@example.com", password: "wrong-password" }));
    if (res.status === 429) {
      saw429 = true;
      break;
    }
  }
  assert.equal(saw429, true);
});
