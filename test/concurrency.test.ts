import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { newUser, startApp, type App } from "./helpers.js";

let app: App;
before(async () => (app = await startApp()));
after(() => app.stop());

test("simultaneous adds from two restaurants never mix in one cart", async () => {
  const user = await newUser(app);
  const [other] = await app.db.query<any>(
    `SELECT d.id FROM dishes d JOIN restaurants r ON r.id=d.restaurant_id
     WHERE r.city='Bengaluru' AND r.is_open AND r.id<>'R001' ORDER BY d.id LIMIT 1`);
  const results = await Promise.all([
    user.call("add_to_cart", { dish_id: "D0001" }),
    user.call("add_to_cart", { dish_id: other.id }),
  ]);
  assert.equal(results.filter((r) => r.ok).length, 1);
  assert.equal((await user.call("view_cart")).data.items.length, 1);
});
