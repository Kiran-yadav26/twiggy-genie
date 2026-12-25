import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { newSession, runTurn } from "../src/genie/agent.js";
import { isYes, statedAllergens, statedBudget } from "../src/genie/constraints.js";
import { withFallback } from "../src/genie/llm.js";
import { findItems, fixSpelling } from "../src/genie/menu-words.js";
import { ruleModel } from "../src/genie/rules.js";
import { normalize } from "../src/genie/text.js";
import { newUser, startApp, type App } from "./helpers.js";

let app: App;
before(async () => (app = await startApp()));
after(() => app.stop());

async function chat(profile: object = {}) {
  const user = await newUser(app, { city: "Chennai", ...profile });
  const session = newSession();
  const say = async (text: string) =>
    (await runTurn({ model: ruleModel(), tools: user.client, session, text, context: { profile: await user.profile(), usuals: [] } })).reply;
  const cart = async () => app.services.carts.get(await user.profile());
  const orders = () => app.services.orders.list(user.userId);
  return { say, cart, orders, session };
}

test("understands Hindi, Hinglish, typos and several dishes", () => {
  const items = (s: string) => findItems(fixSpelling(normalize(s)));
  assert.deepEqual(items("2 panner biriyani and ek gulab jamun"), [{ query: "paneer biryani", quantity: 2 }, { query: "gulab jamun", quantity: 1 }]);
  assert.deepEqual(items("मुझे दो मसाला डोसा चाहिए"), [{ query: "masala dosa", quantity: 2 }]);
  assert.deepEqual(items("order kar do"), []);
  assert.deepEqual(items("something spicy, no peanuts and no egg"), []);
  assert.deepEqual(items("masala dosa without peanut"), [{ query: "masala dosa", quantity: undefined }]);
  assert.deepEqual(statedAllergens("मूंगफली मत डालना"), ["peanut"]);
  assert.equal(statedBudget("३०० के अंदर कुछ"), 300);
  assert.ok(isYes("हाँ") && isYes("ठीक है"));
});

test("a whole conversation: add several, edit, view, checkout, reorder, cancel", async () => {
  const c = await chat({ diet: "veg" });
  assert.match(await c.say("hello"), /Hi/);
  await c.say("2 paneer biryani and 1 gulab jamun");
  assert.ok((await c.cart()).items.length >= 1);
  await c.say("make it three");
  assert.ok((await c.cart()).items.some((i) => i.quantity === 3));
  assert.match(await c.say("show my cart"), /Total ₹/);
  await c.say("clear my cart");
  assert.equal((await c.cart()).items.length, 0);
  await c.say("मसाला डोसा चाहिए");
  assert.match(await c.say("हाँ"), /Order placed/);
  assert.equal((await c.orders()).length, 1);
  await c.say("repeat my last order");
  await c.say("yes");
  assert.equal((await c.orders()).length, 2);
  await c.say("cancel my order");
  assert.ok((await c.orders()).some((o) => o.status === "CANCELLED"));
});

test("lists options and picks by position; says what isn't sold", async () => {
  const c = await chat();
  assert.match(await c.say("show me biryani options"), /1\. .+\n2\. /);
  await c.say("the second one");
  assert.equal((await c.cart()).items.length, 1);
  assert.match(await c.say("I want a pizza"), /sells pizza/);
});

test("checkout from chat shows a preview and still waits for yes", async () => {
  const c = await chat();
  await c.say("chicken biryani");
  await c.say("what is the weather");
  assert.match(await c.say("checkout"), /Reply "yes"/);
  assert.equal((await c.orders()).length, 0);
});

test("if the LLM is down, ordering still works", async () => {
  const user = await newUser(app, { city: "Chennai" });
  const broken = { name: "down", complete: async () => { throw new Error("429"); } };
  const result = await runTurn({
    model: withFallback(broken, ruleModel()), tools: user.client, session: newSession(),
    text: "masala dosa", context: { profile: await user.profile(), usuals: [] },
  });
  assert.match(result.reply, /Reply "yes"/);
});
