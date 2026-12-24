import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { etaMinutes, isWithinHours } from "../src/domain/eta.js";
import { startApp, type App } from "./helpers.js";

let app: App;
before(async () => (app = await startApp()));
after(() => app.stop());

const json = (body: object, headers: Record<string, string> = {}) => ({
  method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body),
});
const account = {
  email: "asha@example.com", password: "a-long-password", name: "Asha", address: "12 MG Road",
  city: "Bengaluru", diet: "veg", allergens: ["dairy"], budget: 400,
};

test("ETA adds travel time to prep time; opening hours can wrap past midnight", () => {
  const here = { lat: 12.97, lng: 77.59 };
  assert.equal(etaMinutes(15, here, here), 15);
  assert.ok(etaMinutes(15, here, { lat: 13.06, lng: 77.59 }) >= 44);
  assert.equal(isWithinHours("18:00-02:00", new Date("2026-01-01T19:00:00Z")), true); // 00:30 IST
  assert.equal(isWithinHours("10:00-23:00", new Date("2026-01-01T19:00:00Z")), false);
});

test("sign up, log in, use the cookie session and filter search", async () => {
  const signup = await fetch(`${app.url}/api/auth/signup`, json(account));
  assert.equal(signup.status, 201);
  assert.equal((await fetch(`${app.url}/api/auth/signup`, json(account))).status, 409);
  assert.equal((await fetch(`${app.url}/api/auth/login`, json({ email: account.email, password: "wrong-password" }))).status, 401);
  const login = await fetch(`${app.url}/api/auth/login`, json({ email: account.email, password: account.password }));
  const cookie = login.headers.get("set-cookie")!;
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Strict/);

  const res = await fetch(`${app.url}/api/restaurants?max_price=300&min_rating=4&max_eta_minutes=45&limit=20`, {
    headers: { cookie: cookie.split(";")[0] },
  });
  const data: any = await res.json();
  assert.ok(data.restaurants.length > 0);
  for (const r of data.restaurants) {
    assert.ok(r.rating >= 4 && r.city === "Bengaluru");
    for (const d of r.matching_dishes)
      assert.ok(d.price <= 300 && d.eta_minutes <= 45 && d.veg_type === "veg" && !d.allergens.includes("dairy"));
  }
});

test("the API requires auth and validates input", async () => {
  assert.equal((await fetch(`${app.url}/api/cart`)).status, 401);
  const bad = await fetch(`${app.url}/api/eval/token`, json({ diet: "carnivore" }));
  assert.equal(bad.status, 400);
});

test("chat streams tool calls and a preview over SSE", async () => {
  const { token }: any = await (await fetch(`${app.url}/api/eval/token`, json({ diet: "veg", city: "Bengaluru" }))).json();
  const res = await fetch(`${app.url}/api/chat`, json({ message: "masala dosa" }, { Authorization: `Bearer ${token}` }));
  const body = await res.text();
  assert.match(body, /"name":"search_restaurants"/);
  assert.match(body, /"type":"cart"/);
  assert.match(body, /"type":"done"/);
});
