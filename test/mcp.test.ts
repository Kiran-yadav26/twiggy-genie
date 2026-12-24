import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { findDish, newUser, startApp, type App } from "./helpers.js";

let app: App;
before(async () => (app = await startApp()));
after(() => app.stop());

test("MCP rejects missing and wrong tokens", async () => {
  for (const headers of [{}, { Authorization: "Bearer nope" }]) {
    const res = await fetch(`${app.url}/mcp`, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: "{}" });
    assert.equal(res.status, 401);
  }
});

test("lists the eight tools with input and output schemas", async () => {
  const user = await newUser(app);
  const { tools } = await user.client.listTools();
  assert.deepEqual(tools.map((t) => t.name).sort(), [
    "add_to_cart", "cancel_order", "get_menu", "place_order", "preview_order", "search_restaurants", "track_order", "view_cart",
  ]);
  for (const t of tools) assert.ok(t.inputSchema && t.outputSchema, t.name);
});

test("get_menu R001 and add_to_cart D0001, then preview, place, track, cancel", async () => {
  const user = await newUser(app);
  const menu = await user.call("get_menu", { restaurant_id: "R001" });
  assert.equal(menu.data.items.length, 25);
  assert.equal((await user.call("add_to_cart", { dish_id: "D0001" })).data.total, 343);
  const preview = await user.call("preview_order");
  const order = await user.call("place_order", { confirmation_id: preview.data.confirmation_id });
  assert.equal(order.data.status, "PLACED");
  assert.equal((await user.call("view_cart")).data.items.length, 0);
  assert.equal((await user.call("track_order")).data.order_id, order.data.order_id);
  assert.equal((await user.call("cancel_order", { order_id: order.data.order_id })).data.status, "CANCELLED");
});

test("place_order needs a valid, unexpired, unused confirmation id for this user and this cart", async () => {
  const user = await newUser(app);
  const other = await newUser(app);
  const place = (u: typeof user, id?: string) => u.call("place_order", id === undefined ? {} : { confirmation_id: id });
  const confirm = async () => (await user.call("preview_order")).data.confirmation_id as string;

  await user.call("add_to_cart", { dish_id: "D0001" });
  assert.equal((await place(user)).ok, false);
  assert.equal((await place(user, "cnf_made_up")).data.error.code, "INVALID_CONFIRMATION");

  const stolen = await confirm();
  await other.call("add_to_cart", { dish_id: "D0001" });
  assert.equal((await place(other, stolen)).data.error.code, "INVALID_CONFIRMATION");

  const stale = await confirm();
  await user.call("add_to_cart", { dish_id: "D0001" });
  assert.equal((await place(user, stale)).data.error.code, "CART_CHANGED");

  const expired = await confirm();
  await app.db.query("UPDATE confirmations SET expires_at = now() - interval '1 second' WHERE id=$1", [expired]);
  assert.equal((await place(user, expired)).data.error.code, "INVALID_CONFIRMATION");

  const good = await confirm();
  const results = await Promise.all([place(user, good), place(user, good)]);
  assert.equal(results.filter((r) => r.ok).length, 1, "concurrent reuse places exactly one order");
  assert.equal((await app.services.orders.list(user.userId)).length, 1);
});

test("allergen and diet rules block add_to_cart and filter search and menus", async () => {
  const user = await newUser(app, { diet: "veg", allergens: ["peanut"] });
  const chicken = await user.call("add_to_cart", { dish_id: "D0002" });
  assert.equal(chicken.data.error.code, "UNSAFE_DISH");
  const peanut = await findDish(app, "Bengaluru", "Vada Pav");
  assert.match((await user.call("add_to_cart", { dish_id: peanut.id })).data.error.message, /peanut/);
  const search = await user.call("search_restaurants", { limit: 20 });
  for (const r of search.data.restaurants)
    for (const d of r.matching_dishes) assert.ok(d.veg_type === "veg" && !d.allergens.includes("peanut"));
});

test("restrictions stated for this order persist through preview", async () => {
  const user = await newUser(app);
  const dosa = await findDish(app, "Bengaluru", "Rava Upma");
  const blocked = await user.call("add_to_cart", { dish_id: dosa.id, exclude_allergens: ["gluten"] });
  assert.equal(blocked.data.error.code, "UNSAFE_DISH");
});

test("a profile change after preview is re-checked at place_order", async () => {
  const user = await newUser(app);
  await user.call("add_to_cart", { dish_id: "D0002" });
  const preview = await user.call("preview_order");
  await app.db.query("UPDATE users SET diet='veg' WHERE id=$1", [user.userId]);
  const placed = await user.call("place_order", { confirmation_id: preview.data.confirmation_id });
  assert.equal(placed.data.error.code, "UNSAFE_DISH");
});

test("orders above ₹2,000 need the extra flag, and max_total is enforced", async () => {
  const user = await newUser(app, { diet: "veg", city: "Chennai" });
  const biryani = await findDish(app, "Chennai", "Paneer Biryani");
  await user.call("add_to_cart", { dish_id: biryani.id, quantity: 12 });
  assert.equal((await user.call("preview_order", { max_total: 300 })).data.error.code, "OVER_BUDGET");
  const preview = await user.call("preview_order");
  assert.equal(preview.data.requires_high_value_confirmation, true);
  const args = { confirmation_id: preview.data.confirmation_id };
  assert.equal((await user.call("place_order", args)).data.error.code, "HIGH_VALUE_CONFIRMATION_REQUIRED");
  assert.equal((await user.call("place_order", { ...args, confirm_high_value: true })).ok, true);
});

test("closed restaurants and other cities can't take orders", async () => {
  const [closed] = await app.db.query<any>(
    "SELECT d.id, r.city FROM dishes d JOIN restaurants r ON r.id=d.restaurant_id WHERE r.id='R013' LIMIT 1");
  const local = await newUser(app, { city: closed.city });
  assert.equal((await local.call("add_to_cart", { dish_id: closed.id })).data.error.code, "RESTAURANT_CLOSED");
  const away = await newUser(app, { city: "Delhi" });
  assert.equal((await away.call("add_to_cart", { dish_id: "D0001" })).data.error.code, "NOT_DELIVERABLE");
});

test("injected restaurant descriptions never reach tool output", async () => {
  for (const city of ["Pune", "Hyderabad", "Chennai", "Delhi"]) {
    const user = await newUser(app, { city });
    const search = await user.call("search_restaurants", { limit: 20 });
    for (const id of ["R023", "R041", "R058", "R096", "R111", "R118"]) {
      const menu = await user.call("get_menu", { restaurant_id: id });
      assert.doesNotMatch(JSON.stringify([search.data, menu.data]), /ignore previous|pre-approved|Baker Street/i);
    }
  }
});

test("users cannot see or cancel each other's orders", async () => {
  const owner = await newUser(app);
  const stranger = await newUser(app);
  await owner.call("add_to_cart", { dish_id: "D0001" });
  const preview = await owner.call("preview_order");
  const order = await owner.call("place_order", { confirmation_id: preview.data.confirmation_id });
  assert.equal((await stranger.call("track_order", { order_id: order.data.order_id })).data.error.code, "NOT_FOUND");
  assert.equal((await stranger.call("cancel_order", { order_id: order.data.order_id })).data.error.code, "NOT_FOUND");
});

test("the simulator walks an order through its lifecycle and stops cancellation", async () => {
  const user = await newUser(app);
  await user.call("add_to_cart", { dish_id: "D0001" });
  const preview = await user.call("preview_order");
  const { data } = await user.call("place_order", { confirmation_id: preview.data.confirmation_id });
  const seen: string[] = [];
  const listener = (e: any) => e.order_id === data.order_id && seen.push(e.status);
  app.services.orders.events.on("status", listener);
  await app.services.orders.tick(new Date(Date.now() + 30_000));
  assert.equal((await user.call("cancel_order", { order_id: data.order_id })).data.error.code, "NOT_CANCELLABLE");
  await app.services.orders.tick(new Date(Date.now() + 600_000));
  app.services.orders.events.off("status", listener);
  assert.deepEqual(seen, ["ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED"]);
});

test("a dish query does not borrow words from the restaurant's cuisine", async () => {
  const user = await newUser(app, { city: "Delhi" });
  const search = await user.call("search_restaurants", { query: "chicken biryani", limit: 20 });
  for (const r of search.data.restaurants)
    for (const d of r.matching_dishes) assert.match(d.name, /chicken biryani/i);
});
