import type { Database } from "../db.js";
import { authService } from "./auth.js";
import { cartService } from "./cart.js";
import { catalogService } from "./catalog.js";
import { orderService } from "./orders.js";

export function createServices(db: Database) {
  const carts = cartService(db);
  return { db, auth: authService(db), catalog: catalogService(db), carts, orders: orderService(db, carts) };
}
export type Services = ReturnType<typeof createServices>;
