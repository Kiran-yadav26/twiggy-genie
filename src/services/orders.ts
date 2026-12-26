import { EventEmitter } from "node:events";
import { randomBytes } from "node:crypto";
import { config, HIGH_VALUE_LIMIT } from "../config.js";
import { lockUser, type Database } from "../db.js";
import { AppError, type Profile } from "../domain/types.js";
import { assertOrderable, snapshot, type CartService } from "./cart.js";

export const STATUSES = ["PLACED", "ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED", "CANCELLED"] as const;
/** Seconds after placement at which the simulator moves an order into each status. */
const TIMELINE = [
  { from: "PLACED", to: "ACCEPTED", after: 10 },
  { from: "ACCEPTED", to: "PREPARING", after: 25 },
  { from: "PREPARING", to: "OUT_FOR_DELIVERY", after: 60 },
  { from: "OUT_FOR_DELIVERY", to: "DELIVERED", after: 120 },
];
const CANCELLABLE = ["PLACED", "ACCEPTED"];

export interface OrderEvent {
  order_id: string;
  user_id: string;
  status: (typeof STATUSES)[number];
}

const toView = (o: any) => ({
  order_id: o.id as string,
  status: o.status as string,
  restaurant_id: o.restaurant_id as string,
  restaurant_name: o.restaurant_name as string,
  items: o.items as { dish_id: string; name: string; quantity: number; unit_price: number }[],
  total: o.total as number,
  delivery_address: o.address as string,
  eta_minutes: o.eta_minutes as number,
  placed_at: new Date(o.placed_at).toISOString(),
  cancellable: CANCELLABLE.includes(o.status),
});
export type OrderView = ReturnType<typeof toView>;

const SELECT = "SELECT o.*, r.name AS restaurant_name FROM orders o JOIN restaurants r ON r.id=o.restaurant_id";

export function orderService(db: Database, carts: CartService) {
  const events = new EventEmitter();
  events.setMaxListeners(0);
  let ticking = false;

  async function get(userId: string, orderId?: string): Promise<OrderView> {
    const [row] = orderId
      ? await db.query(`${SELECT} WHERE o.user_id=$1 AND o.id=$2`, [userId, orderId])
      : await db.query(`${SELECT} WHERE o.user_id=$1 ORDER BY o.placed_at DESC LIMIT 1`, [userId]);
    if (!row) throw new AppError("NOT_FOUND", orderId ? `No order ${orderId}` : "No orders yet", 404);
    return toView(row);
  }

  return {
    events,
    get,

    async list(userId: string) {
      return (await db.query(`${SELECT} WHERE o.user_id=$1 ORDER BY o.placed_at DESC LIMIT 20`, [userId])).map(toView);
    },

    /** The only way an order is created: it consumes a valid, unexpired confirmation id. */
    async place(profile: Profile, confirmationId: string, opts: { confirm_high_value?: boolean } = {}) {
      const orderId = `ord_${randomBytes(9).toString("base64url")}`;
      await db.tx(async (q) => {
        await lockUser(q, profile.userId);
        // Marking it used first makes concurrent calls with the same id lose; any error below rolls this back.
        const [confirmation] = await q.query(
          `UPDATE confirmations SET used_at=now()
           WHERE id=$1 AND user_id=$2 AND used_at IS NULL AND expires_at > now() RETURNING *`,
          [confirmationId ?? "", profile.userId]);
        if (!confirmation)
          throw new AppError("INVALID_CONFIRMATION",
            "Missing, expired or already used confirmation id. Call preview_order and show it to the user first.");
        const state = await carts.load(q, profile.userId);
        assertOrderable(profile, state);
        const cart = carts.view(profile, state);
        if (snapshot(cart) !== confirmation.snapshot)
          throw new AppError("CART_CHANGED", "The cart changed after the preview. Call preview_order again.");
        if (cart.total > HIGH_VALUE_LIMIT && !opts.confirm_high_value)
          throw new AppError("HIGH_VALUE_CONFIRMATION_REQUIRED",
            `This order is ₹${cart.total}, above ₹${HIGH_VALUE_LIMIT}. Ask the user to confirm the amount again, then retry with confirm_high_value=true.`);
        const now = new Date().toISOString();
        const items = cart.items.map(({ dish_id, name, quantity, unit_price }) => ({ dish_id, name, quantity, unit_price }));
        await q.query(
          `INSERT INTO orders (id,user_id,restaurant_id,items,total,address,status,eta_minutes,placed_at,updated_at)
           VALUES ($1,$2,$3,$4,$5,$6,'PLACED',$7,$8,$8)`,
          [orderId, profile.userId, cart.restaurant_id, JSON.stringify(items), cart.total, cart.delivery_address,
            cart.eta_minutes, now]);
        await carts.clear(profile.userId, q);
      });
      events.emit("status", { order_id: orderId, user_id: profile.userId, status: "PLACED" } satisfies OrderEvent);
      return get(profile.userId, orderId);
    },

    async cancel(userId: string, orderId: string) {
      const [row] = await db.query(
        `UPDATE orders SET status='CANCELLED', updated_at=now()
         WHERE id=$1 AND user_id=$2 AND status IN ('PLACED','ACCEPTED') RETURNING id`,
        [orderId, userId]);
      if (!row) {
        const order = await get(userId, orderId);
        throw new AppError("NOT_CANCELLABLE", `Order ${orderId} is ${order.status} and can no longer be cancelled`, 409);
      }
      events.emit("status", { order_id: orderId, user_id: userId, status: "CANCELLED" } satisfies OrderEvent);
      return get(userId, orderId);
    },

    /** One simulator step: advance every order that is due. */
    async tick(now = new Date()) {
      if (ticking) return;
      ticking = true;
      try {
        for (const step of TIMELINE) {
          const cutoff = new Date(now.getTime() - (step.after * 1000) / config.simSpeed).toISOString();
          const rows = await db.query(
            "UPDATE orders SET status=$1, updated_at=$2 WHERE status=$3 AND placed_at <= $4 RETURNING id, user_id",
            [step.to, now.toISOString(), step.from, cutoff]);
          for (const r of rows)
            events.emit("status", { order_id: r.id, user_id: r.user_id, status: step.to } as OrderEvent);
        }
      } finally {
        ticking = false;
      }
    },

    /** Preference memory: what this user orders most. */
    async usuals(userId: string) {
      const rows = await db.query(
        `SELECT i->>'dish_id' AS dish_id, i->>'name' AS name, r.name AS restaurant_name, r.id AS restaurant_id,
                count(*)::int AS times
         FROM orders o JOIN restaurants r ON r.id=o.restaurant_id, jsonb_array_elements(o.items) i
         WHERE o.user_id=$1 AND o.status <> 'CANCELLED'
         GROUP BY 1,2,3,4 ORDER BY times DESC, max(o.placed_at) DESC LIMIT 3`,
        [userId]);
      return rows as { dish_id: string; name: string; restaurant_name: string; restaurant_id: string; times: number }[];
    },
  };
}
export type OrderService = ReturnType<typeof orderService>;
