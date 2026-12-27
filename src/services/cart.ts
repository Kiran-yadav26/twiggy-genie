import { randomBytes } from "node:crypto";
import { CONFIRMATION_TTL_MS, HIGH_VALUE_LIMIT } from "../config.js";
import { lockUser, type Database, type Queryable } from "../db.js";
import { etaMinutes } from "../domain/eta.js";
import { constraintsFor, violations } from "../domain/safety.js";
import { AppError, type Allergen, type Diet, type Dish, type Profile, type Restaurant } from "../domain/types.js";
import { isOpen, RESTAURANT_COLUMNS } from "./catalog.js";

export const MAX_QUANTITY = 50;

export interface AddToCart {
  dish_id: string;
  quantity?: number;
  mode?: "add" | "set";
  replace_cart?: boolean;
  diet?: Diet;
  exclude_allergens?: Allergen[];
}

async function load(q: Queryable, userId: string) {
  const lines = await q.query<Dish & { quantity: number }>(
    "SELECT d.*, c.quantity FROM cart_items c JOIN dishes d ON d.id=c.dish_id WHERE c.user_id=$1 ORDER BY d.id",
    [userId],
  );
  const [restaurant] = lines.length
    ? await q.query<Restaurant>(`SELECT ${RESTAURANT_COLUMNS} FROM restaurants WHERE id=$1`, [lines[0].restaurant_id])
    : [];
  const [stored] = await q.query<{ diet: Diet | null; allergens: Allergen[] }>(
    "SELECT diet, allergens FROM cart_constraints WHERE user_id=$1",
    [userId],
  );
  return { lines, restaurant: restaurant as Restaurant | undefined, stored };
}

function view(profile: Profile, { lines, restaurant, stored }: Awaited<ReturnType<typeof load>>) {
  const items = lines.map((l) => ({
    dish_id: l.id, name: l.name, quantity: l.quantity, unit_price: l.price,
    line_total: l.price * l.quantity, allergens: l.allergens, veg_type: l.veg_type, spice_level: l.spice_level,
  }));
  const total = items.reduce((sum, i) => sum + i.line_total, 0);
  const warnings: string[] = [];
  const constraints = constraintsFor(profile, { diet: stored?.diet ?? undefined, exclude_allergens: stored?.allergens });
  for (const line of lines) {
    const reasons = violations(line, constraints);
    if (reasons.length) warnings.push(`${line.name} is blocked: ${reasons.join(", ")}`);
  }
  if (profile.budget && total > profile.budget) warnings.push(`Total ₹${total} is over your default budget of ₹${profile.budget}`);
  if (total > HIGH_VALUE_LIMIT) warnings.push(`Total is above ₹${HIGH_VALUE_LIMIT}: the user must confirm a second time`);
  return {
    restaurant_id: restaurant?.id ?? null,
    restaurant_name: restaurant?.name ?? null,
    items,
    total,
    eta_minutes: restaurant ? etaMinutes(Math.max(...lines.map((l) => l.prep_minutes)), restaurant, profile) : null,
    delivery_address: profile.address,
    warnings,
  };
}
export type CartView = ReturnType<typeof view>;

/** Everything that must hold for the current cart to become an order. */
export function assertOrderable(profile: Profile, state: Awaited<ReturnType<typeof load>>): void {
  const { lines, restaurant, stored } = state;
  if (!lines.length || !restaurant) throw new AppError("EMPTY_CART", "The cart is empty");
  if (restaurant.city !== profile.city)
    throw new AppError("NOT_DELIVERABLE", `${restaurant.name} does not deliver to ${profile.city}`);
  if (!isOpen(restaurant)) throw new AppError("RESTAURANT_CLOSED", `${restaurant.name} is closed and cannot take orders`);
  const constraints = constraintsFor(profile, { diet: stored?.diet ?? undefined, exclude_allergens: stored?.allergens });
  for (const line of lines) {
    const reasons = violations(line, constraints);
    if (reasons.length) throw new AppError("UNSAFE_DISH", `${line.name} is blocked: ${reasons.join(", ")}`);
  }
}

export const snapshot = (cart: CartView) =>
  JSON.stringify([cart.delivery_address, cart.items.map((i) => [i.dish_id, i.quantity, i.unit_price])]);

export function cartService(db: Database) {
  return {
    load,
    view,

    async get(profile: Profile, q: Queryable = db) {
      return view(profile, await load(q, profile.userId));
    },

    async add(profile: Profile, input: AddToCart) {
      const quantity = input.quantity ?? 1;
      const mode = input.mode ?? "add";
      if (!Number.isInteger(quantity) || quantity < 0 || quantity > MAX_QUANTITY || (mode === "add" && quantity === 0))
        throw new AppError("BAD_QUANTITY", `Quantity must be between 1 and ${MAX_QUANTITY} (0 with mode "set" removes)`);

      return db.tx(async (q) => {
        await lockUser(q, profile.userId);
        const state = await load(q, profile.userId);
        if (quantity === 0) {
          await q.query("DELETE FROM cart_items WHERE user_id=$1 AND dish_id=$2", [profile.userId, input.dish_id]);
          const after = await load(q, profile.userId);
          if (!after.lines.length) await q.query("DELETE FROM cart_constraints WHERE user_id=$1", [profile.userId]);
          return view(profile, after);
        }
        const [dish] = await q.query<Dish>("SELECT * FROM dishes WHERE id=$1", [input.dish_id]);
        if (!dish) throw new AppError("NOT_FOUND", `No dish ${input.dish_id}`, 404);
        const [restaurant] = await q.query<Restaurant>(
          `SELECT ${RESTAURANT_COLUMNS} FROM restaurants WHERE id=$1`, [dish.restaurant_id]);
        if (restaurant.city !== profile.city)
          throw new AppError("NOT_DELIVERABLE", `${restaurant.name} is in ${restaurant.city} and does not deliver to ${profile.city}`);
        if (!isOpen(restaurant)) throw new AppError("RESTAURANT_CLOSED", `${restaurant.name} is closed and cannot take orders`);

        const stored = merge(state.stored, input);
        const constraints = constraintsFor(profile, { diet: stored.diet ?? undefined, exclude_allergens: stored.allergens });
        if (input.diet) constraints.diet.push(input.diet);
        const reasons = violations(dish, constraints);
        if (reasons.length) throw new AppError("UNSAFE_DISH", `Not added. ${dish.name} is blocked: ${reasons.join(", ")}`);

        if (state.restaurant && state.restaurant.id !== restaurant.id) {
          if (!input.replace_cart)
            throw new AppError("DIFFERENT_RESTAURANT",
              `Cart has items from ${state.restaurant.name}. Ask the user, then retry with replace_cart=true.`);
          await q.query("DELETE FROM cart_items WHERE user_id=$1", [profile.userId]);
        }
        const current = state.restaurant?.id === restaurant.id ? (state.lines.find((l) => l.id === dish.id)?.quantity ?? 0) : 0;
        const next = mode === "set" ? quantity : current + quantity;
        if (next > MAX_QUANTITY) throw new AppError("BAD_QUANTITY", `At most ${MAX_QUANTITY} of one dish`);
        await q.query(
          `INSERT INTO cart_items (user_id,dish_id,quantity) VALUES ($1,$2,$3)
           ON CONFLICT (user_id,dish_id) DO UPDATE SET quantity=excluded.quantity`,
          [profile.userId, dish.id, next]);
        await saveConstraints(q, profile.userId, stored);
        return view(profile, await load(q, profile.userId));
      });
    },

    /** Ends per-order restrictions (a new chat). The profile still applies. */
    async clearConstraints(userId: string) {
      await db.query("DELETE FROM cart_constraints WHERE user_id=$1", [userId]);
    },

    async clear(userId: string, q: Queryable = db) {
      await q.query("DELETE FROM cart_items WHERE user_id=$1", [userId]);
      await q.query("DELETE FROM cart_constraints WHERE user_id=$1", [userId]);
    },

    /** Validates the cart and issues the single-use confirmation id that place_order requires. */
    async preview(profile: Profile, opts: { max_total?: number; diet?: Diet; exclude_allergens?: Allergen[] } = {}) {
      // Saved in its own transaction: a restriction must stick even when the preview is then refused.
      if (opts.diet || opts.exclude_allergens?.length)
        await db.tx(async (q) => {
          await lockUser(q, profile.userId);
          const { stored } = await load(q, profile.userId);
          await saveConstraints(q, profile.userId, merge(stored, opts));
        });
      return db.tx(async (q) => {
        await lockUser(q, profile.userId);
        const state = await load(q, profile.userId);
        assertOrderable(profile, state);
        const cart = view(profile, state);
        if (opts.max_total !== undefined && cart.total > opts.max_total)
          throw new AppError("OVER_BUDGET", `Total ₹${cart.total} is over the ₹${opts.max_total} limit for this order`);
        const confirmationId = `cnf_${randomBytes(18).toString("base64url")}`;
        const expiresAt = new Date(Date.now() + CONFIRMATION_TTL_MS).toISOString();
        // A new preview supersedes older ones.
        await q.query("DELETE FROM confirmations WHERE user_id=$1 AND used_at IS NULL", [profile.userId]);
        await q.query(
          "INSERT INTO confirmations (id,user_id,snapshot,total,max_total,expires_at) VALUES ($1,$2,$3,$4,$5,$6)",
          [confirmationId, profile.userId, snapshot(cart), cart.total, opts.max_total ?? null, expiresAt]);
        return {
          confirmation_id: confirmationId,
          expires_at: expiresAt,
          requires_high_value_confirmation: cart.total > HIGH_VALUE_LIMIT,
          cart,
        };
      });
    },
  };
}

type Stored = { diet: Diet | null; allergens: Allergen[] };

function merge(current: Stored | undefined, extra: { diet?: Diet; exclude_allergens?: Allergen[] }): Stored {
  return {
    diet: extra.diet && extra.diet !== "nonveg" ? stricter(current?.diet, extra.diet) : (current?.diet ?? null),
    allergens: [...new Set([...(current?.allergens ?? []), ...(extra.exclude_allergens ?? [])])],
  };
}

async function saveConstraints(q: Queryable, userId: string, c: Stored) {
  await q.query(
    `INSERT INTO cart_constraints (user_id,diet,allergens) VALUES ($1,$2,$3)
     ON CONFLICT (user_id) DO UPDATE SET diet=excluded.diet, allergens=excluded.allergens`,
    [userId, c.diet, JSON.stringify(c.allergens)]);
}

const STRICTNESS: Diet[] = ["nonveg", "eggetarian", "veg", "jain"];
function stricter(a: Diet | null | undefined, b: Diet): Diet {
  return a && STRICTNESS.indexOf(a) > STRICTNESS.indexOf(b) ? a : b;
}
export type CartService = ReturnType<typeof cartService>;
