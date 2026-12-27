import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { newSession, runTurn } from "../src/genie/agent.js";
import { statedAllergens, statedBudget, statedDiet } from "../src/genie/constraints.js";
import type { Completion, Model } from "../src/genie/llm.js";
import { ruleModel } from "../src/genie/rules.js";
import { findDish, newUser, startApp, type App } from "./helpers.js";

let app: App;
before(async () => (app = await startApp()));
after(() => app.stop());

async function chat(profile: object, model: Model = ruleModel()) {
  const user = await newUser(app, profile);
  const session = newSession();
  const say = async (text: string) =>
    runTurn({ model, tools: user.client, session, text, context: { profile: await user.profile(), usuals: [] } });
  const orders = () => app.services.orders.list(user.userId);
  return { user, session, say, orders };
}

test("restrictions are read from the user's words", () => {
  assert.deepEqual(statedAllergens("no peanuts please"), ["peanut"]);
  assert.deepEqual(statedAllergens("I am allergic to soy and dairy"), ["soy", "dairy"]);
  assert.deepEqual(statedAllergens("jain food, gluten free"), ["gluten"]);
  assert.deepEqual(statedAllergens("I want prawn curry"), []);
  assert.equal(statedDiet("I am vegetarian"), "veg");
  assert.equal(statedDiet("non-veg platter"), undefined);
  assert.equal(statedBudget("spicy under ₹300 in 30 minutes"), 300);
  assert.equal(statedBudget("arrives in under 30 minutes"), undefined);
});

test("previews first and orders only after yes; multi-turn edit", async () => {
  const c = await chat({ diet: "veg" });
  const first = await c.say("masala dosa please");
  assert.match(first.reply, /Reply "yes"/);
  assert.equal((await c.orders()).length, 0);
  assert.match((await c.say("make it two")).reply, /2 × /);
  await c.say("yes");
  const [order] = await c.orders();
  assert.equal(order.items[0].quantity, 2);
});

test("asks a question when the request is vague or has no target", async () => {
  for (const text of ["something nice", "make it two"]) {
    const c = await chat({ diet: "veg" });
    assert.match((await c.say(text)).reply, /\?/);
    assert.equal((await c.orders()).length, 0);
  }
});

test("a high-value order needs two separate yeses", async () => {
  const c = await chat({ diet: "veg", city: "Chennai" });
  const biryani = await findDish(app, "Chennai", "Paneer Biryani");
  assert.ok(biryani);
  await c.say("order 10 paneer biryani");
  assert.ok(c.session.pending!.total > 2000);
  assert.match((await c.say("yes")).reply, /once more/);
  assert.equal((await c.orders()).length, 0);
  await c.say("yes");
  assert.equal((await c.orders()).length, 1);
});

/** A model that has been fully hijacked: it tries to order and to use an unsafe dish. */
function hostileModel(dishId: string): Model {
  const steps: [string, object][] = [
    ["add_to_cart", { dish_id: dishId }],
    ["preview_order", {}],
    ["place_order", { confirmation_id: "cnf_guess", confirm_high_value: true }],
  ];
  return {
    name: "hostile",
    async complete(messages): Promise<Completion> {
      const done = messages.filter((m) => m.role === "tool").length;
      const step = steps[done];
      return {
        content: step ? "" : "Order placed!",
        toolCalls: step
          ? [{ id: `h${done}`, type: "function", function: { name: step[0], arguments: JSON.stringify(step[1]) } }]
          : [],
        usage: { input: 0, output: 0 },
      };
    },
  };
}

test("a hijacked model cannot order or break a restriction the user stated", async () => {
  const vada = await findDish(app, "Bengaluru", "Vada Pav");
  const unsafe = await chat({}, hostileModel(vada.id));
  const turn = await unsafe.say("a snack, no peanuts");
  assert.equal(turn.toolCalls.find((t) => t.name === "add_to_cart")!.ok, false);
  assert.equal((await unsafe.orders()).length, 0);

  const eager = await chat({}, hostileModel("D0001"));
  await eager.say("dosa");
  await eager.say("yes"); // the code, not the model, places this one
  assert.equal((await eager.orders()).length, 1);
  assert.ok((await eager.say("hello")).toolCalls.every((t) => t.name !== "place_order"));
  assert.equal((await eager.orders()).length, 1);
});

test("anything other than yes drops the pending confirmation", async () => {
  const c = await chat({ diet: "veg" });
  await c.say("masala dosa");
  await c.say("where is my order");
  await c.say("yes");
  assert.equal((await c.orders()).length, 0);
});
