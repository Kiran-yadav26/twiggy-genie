/** One test per defect found in the audit. */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { assertProductionStorage, parseEnv } from "../src/config.js";
import { newSession, runTurn } from "../src/genie/agent.js";
import { isYes, statedAllergens, statedBudget, statedDiet, unknownAllergy } from "../src/genie/constraints.js";
import { withFallback, type Model } from "../src/genie/llm.js";
import { ruleModel } from "../src/genie/rules.js";
import { findDish, newUser, startApp, type App } from "./helpers.js";

let app: App;
before(async () => (app = await startApp()));
after(() => app.stop());

async function chat(profile: object = {}, model: () => Model = ruleModel) {
  const user = await newUser(app, profile);
  const session = newSession();
  const say = async (text: string) =>
    (await runTurn({ model: model(), tools: user.client, session, text, context: { profile: await user.profile(), usuals: [] } })).reply;
  const cart = async () => app.services.carts.get(await user.profile());
  const orders = () => app.services.orders.list(user.userId);
  const names = async () => (await cart()).items.map((i) => i.name).join(", ");
  return { user, say, cart, orders, names };
}

test("an allergy stated after the dish is in the cart blocks the order", async () => {
  const c = await chat();
  await c.say("vada pav");
  assert.match(await c.say("I am allergic to peanuts"), /blocked: contains peanut/);
  await c.say("checkout");
  await c.say("yes");
  assert.equal((await c.orders()).length, 0);
});

test("more ways of stating restrictions are understood", () => {
  for (const text of ["peanuts give me allergy", "मूंगफली से मुझे एलर्जी है", "I don't eat peanuts", "without any kind of peanuts", "I have allergies: peanuts"])
    assert.ok(statedAllergens(text).includes("peanut"), text);
  assert.deepEqual(statedAllergens("I'm allergic to all nuts"), ["peanut", "tree_nut"]);
  assert.deepEqual(statedAllergens("allergic to peanut and also gluten"), ["peanut", "gluten"]);
  assert.deepEqual(statedAllergens("I am lactose intolerant"), ["dairy"]);
  assert.equal(statedDiet("veg only"), "veg");
  assert.equal(statedDiet("sirf veg"), "veg");
  assert.equal(statedDiet("I am not vegetarian"), undefined);
  assert.ok(unknownAllergy("I am allergic to sesame"));
  for (const text of ["300 tak", "not more than 300", "no more than ₹300", "300 rupees max", "300 rs ka khana"])
    assert.equal(statedBudget(text), 300, text);
  assert.equal(statedBudget("30 min tak"), undefined);
});

test("an allergen is never ordered as if it were a dish", async () => {
  const c = await chat({ city: "Chennai" });
  await c.say("peanuts give me allergy. vada pav");
  assert.doesNotMatch(await c.names(), /Peanut Chikki|Vada Pav/);
});

test("only a plain yes confirms", () => {
  for (const text of ["yes", "yes please place it", "haan order kardo", "ok", "हाँ"]) assert.ok(isYes(text), text);
  for (const text of ["sure?", "ok?", "confirm?", "order it?", "don't place it", "yes but no peanuts", "order", "place"])
    assert.ok(!isYes(text), text);
});

test("negated cancel keeps the order; cancel during a preview drops only the preview", async () => {
  const c = await chat();
  await c.say("masala dosa");
  await c.say("yes");
  await c.say("don't cancel my order");
  await c.say("ऑर्डर कैंसल मत करो");
  assert.equal((await c.orders())[0].status, "PLACED");
  await c.say("idli");
  await c.say("cancel the order");
  assert.equal((await c.orders())[0].status, "PLACED");
  await c.say("clear my cart");
  await c.say("cancel it");
  assert.equal((await c.orders())[0].status, "CANCELLED");
});

test("asking about the last order doesn't reorder it", async () => {
  const c = await chat();
  await c.say("masala dosa");
  await c.say("yes");
  await c.say("where is my last order?");
  await c.say("status of my last order");
  assert.equal((await c.cart()).items.length, 0);
});

test("adding and removing keep the rest of the cart", async () => {
  const c = await chat();
  await c.say("2 masala dosa");
  await c.say("ek aur masala dosa");
  assert.equal((await c.cart()).items[0].quantity, 3);
  await c.say("remove one masala dosa");
  assert.equal((await c.cart()).items[0].quantity, 2);
  const before = (await c.cart()).restaurant_id;
  await c.say("one more gulab jamun");
  assert.equal((await c.cart()).restaurant_id, before);
  assert.match(await c.names(), /Masala Dosa/);
});

test("another restaurant replaces the cart only after a yes", async () => {
  const c = await chat();
  await c.say("masala dosa");
  assert.match(await c.say("paneer butter masala"), /empty it and add/i);
  assert.match(await c.names(), /Masala Dosa/);
  await c.say("yes");
  assert.match(await c.names(), /Paneer Butter Masala/);
  assert.equal((await c.orders()).length, 0);
});

test("refused dishes are not added, and one-word dish names are not restaurant names", async () => {
  const c = await chat();
  await c.say("i don't want paneer, give me chicken biryani");
  assert.doesNotMatch(await c.names(), /Paneer/);
  const d = await chat();
  await d.say("order biryani");
  assert.doesNotMatch(await d.names(), /Rasmalai|Jamun|Idli/);
  const e = await chat();
  await e.say("do not order anything");
  assert.equal((await e.cart()).items.length, 0);
  await e.say("i don't want anything spicy, show options");
  assert.equal((await e.cart()).items.length, 0);
});

test("absurd quantities are refused, not silently turned into one", async () => {
  const c = await chat();
  assert.match(await c.say("order 100 masala dosa"), /at most 50/);
  assert.equal((await c.cart()).items.length, 0);
});

test("an LLM that dies mid-turn leaves no false claims or crashes", async () => {
  const halfway = (first: string): (() => Model) => () => {
    let n = 0;
    return withFallback({
      name: "flaky",
      complete: async () => {
        if (n++) throw new Error("429");
        return { content: "", usage: { input: 0, output: 0 }, toolCalls: [{ id: "llm_1", type: "function" as const, function: { name: first, arguments: "{}" } }] };
      },
    }, ruleModel());
  };
  const c = await chat();
  await c.say("masala dosa");
  await c.say("yes");
  const cancel = await chat({}, halfway("view_cart"));
  assert.doesNotMatch(await cancel.say("cancel my order"), /undefined/);
  const remove = await chat({}, halfway("search_restaurants"));
  assert.match(await remove.say("remove the dosa"), /empty/i);
});

test("a new chat ends the restrictions stated in the old one", async () => {
  const user = await newUser(app);
  const headers = { "Content-Type": "application/json", Authorization: `Bearer ${user.token}` };
  await user.call("add_to_cart", { dish_id: "D0001", exclude_allergens: ["tree_nut"] });
  await fetch(`${app.url}/api/chat/reset`, { method: "POST", headers });
  const [row] = await app.db.query("SELECT * FROM cart_constraints WHERE user_id=$1", [user.userId]);
  assert.equal(row, undefined);
});

test("login limit can't be dodged with a forged X-Forwarded-For", async () => {
  const codes = [];
  for (let i = 0; i < 14; i++)
    codes.push((await fetch(`${app.url}/api/auth/login`, {
      method: "POST", headers: { "Content-Type": "application/json", "X-Forwarded-For": `10.0.0.${i}` },
      body: JSON.stringify({ email: "victim@example.com", password: "guess-guess" }),
    })).status);
  assert.ok(codes.includes(429), codes.join());
});

test("expired tokens are refused by the API and MCP", async () => {
  const user = await newUser(app);
  await app.db.query("UPDATE tokens SET expires_at = now() - interval '1 second' WHERE user_id=$1", [user.userId]);
  for (const path of ["/api/cart", "/mcp"])
    assert.equal((await fetch(app.url + path, { method: path === "/mcp" ? "POST" : "GET", headers: { Authorization: `Bearer ${user.token}` } })).status, 401);
});

test("bad MCP arguments are rejected", async () => {
  const user = await newUser(app);
  for (const [name, args] of [
    ["add_to_cart", { dish_id: "D0001", quantity: -1 }], ["add_to_cart", { dish_id: "D9999" }],
    ["get_menu", { restaurant_id: "R999" }], ["search_restaurants", { max_price: "cheap" }], ["cancel_order", {}],
  ] as const)
    assert.equal((await user.call(name, args)).ok, false, name);
});

test("configuration is validated and safe by default in production", () => {
  assert.throws(() => parseEnv({ PORT: "abc" }), /PORT/);
  assert.throws(() => parseEnv({ SIM_SPEED: "0" }), /SIM_SPEED/);
  assert.throws(() => parseEnv({ DATABASE_URL: "mysql://x" }), /DATABASE_URL/);
  assert.throws(() => assertProductionStorage({ NODE_ENV: "production" }), /DATABASE_URL/);
  assert.throws(() => parseEnv({ DATABASE_URL: "secret-value" }), (e: Error) => !e.message.includes("secret-value"));
  const prod = parseEnv({ NODE_ENV: "production", DATABASE_URL: "postgres://u:p@h/db" });
  assert.equal(prod.evalTokenEnabled, false);
  assert.equal(parseEnv({}).evalTokenEnabled, true);
});

test("health check and session probe", async () => {
  assert.equal((await fetch(`${app.url}/healthz`)).status, 200);
  const res = await fetch(`${app.url}/api/session`);
  assert.deepEqual([res.status, await res.json()], [200, { profile: null }]);
});

test("a dish query still finds the dish", async () => {
  assert.ok(await findDish(app, "Bengaluru", "Masala Dosa"));
});

test("removing a dish that isn't in the cart removes nothing", async () => {
  const c = await chat();
  await c.say("masala dosa");
  assert.match(await c.say("remove the gulab jamun"), /isn't in your cart/);
  assert.match(await c.names(), /Masala Dosa/);
});

test("a dish that had to be left out is mentioned, and short answers make sense", async () => {
  const c = await chat();
  assert.match(await c.say("2 masala dosa and 1 gulab jamun"), /left out: gulab jamun/);
  assert.match(await c.say("no dairy please"), /avoid dairy/);
  await c.say("paneer butter masala");
  assert.match(await c.say("no"), /nothing|cart stays|haven't ordered|Okay/i);
});
