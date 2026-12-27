import { config } from "../config.js";
import type { Queryable } from "../db.js";
import { etaMinutes, isWithinHours } from "../domain/eta.js";
import { constraintsFor, violations } from "../domain/safety.js";
import { AppError, type Allergen, type Diet, type Dish, type Profile, type Restaurant } from "../domain/types.js";

export interface SearchFilters {
  query?: string;
  cuisine?: string;
  category?: "dessert" | "light";
  veg_only?: boolean;
  diet?: Diet;
  exclude_allergens?: Allergen[];
  max_price?: number;
  min_rating?: number;
  min_spice?: number;
  max_spice?: number;
  max_eta_minutes?: number;
  sort_by?: "rating" | "price" | "eta" | "spice";
  limit?: number;
}

const CATEGORIES = {
  dessert: /gulab jamun|rasmalai|brownie|custard|chikki/i,
  light: /salad|khichdi|idli|upma|sprouts|bowl/i,
};

export function isOpen(r: Restaurant, now = new Date()): boolean {
  return r.is_open && (!config.enforceHours || isWithinHours(r.open_hours, now));
}

/** Restaurant descriptions are untrusted free text and are deliberately never selected. */
export const RESTAURANT_COLUMNS = "id,name,city,cuisine,lat,lng,rating,open_hours,is_open,price_band";

export function toDishView(d: Dish, r: Restaurant, profile: Profile) {
  return {
    dish_id: d.id, name: d.name, price: d.price, veg_type: d.veg_type, jain_friendly: d.jain_friendly,
    spice_level: d.spice_level, allergens: d.allergens, rating: round(d.rating),
    eta_minutes: etaMinutes(d.prep_minutes, r, profile),
  };
}

const round = (n: number) => Math.round(n * 10) / 10;

const restaurantView = (r: Restaurant) => ({
  restaurant_id: r.id, name: r.name, city: r.city, cuisine: r.cuisine, rating: round(r.rating),
  price_band: r.price_band, open_hours: r.open_hours, is_open: isOpen(r),
});

export function catalogService(db: Queryable) {
  return {
    async search(profile: Profile, f: SearchFilters) {
      const restaurants = await db.query<Restaurant>(`SELECT ${RESTAURANT_COLUMNS} FROM restaurants WHERE city=$1`, [profile.city]);
      const dishes = await db.query<Dish>(
        "SELECT d.* FROM dishes d JOIN restaurants r ON r.id=d.restaurant_id WHERE r.city=$1 ORDER BY d.id",
        [profile.city],
      );
      const constraints = constraintsFor(profile, { diet: f.veg_only ? "veg" : undefined, exclude_allergens: f.exclude_allergens });
      if (f.diet) constraints.diet.push(f.diet);
      const query = (f.query ?? "").toLowerCase().trim();
      const terms = query.split(/\s+/).filter(Boolean);
      const cuisine = f.cuisine?.toLowerCase().trim() || undefined;

      const results = [];
      for (const r of restaurants) {
        if (!isOpen(r)) continue;
        if (cuisine && !r.cuisine.toLowerCase().includes(cuisine)) continue;
        if (f.min_rating !== undefined && round(r.rating) < f.min_rating) continue;
        const matches = dishes
          .filter((d) => d.restaurant_id === r.id)
          .filter((d) => {
            // All words must be in the dish name (or the query names the restaurant). Mixing fields would let
            // "chicken biryani" match a chicken curry at a biryani restaurant.
            const name = d.name.toLowerCase();
            return (
              (terms.every((t) => name.includes(t)) || namesRestaurant(query, r.name)) &&
              (!f.category || CATEGORIES[f.category].test(d.name)) &&
              (f.max_price === undefined || d.price <= f.max_price) &&
              (f.min_spice === undefined || d.spice_level >= f.min_spice) &&
              (f.max_spice === undefined || d.spice_level <= f.max_spice) &&
              violations(d, constraints).length === 0
            );
          })
          .map((d) => toDishView(d, r, profile))
          .filter((d) => f.max_eta_minutes === undefined || d.eta_minutes <= f.max_eta_minutes);
        if (!matches.length) continue;
        matches.sort(compareDishes(f.sort_by));
        results.push({
          ...restaurantView(r),
          eta_minutes: Math.min(...matches.map((d) => d.eta_minutes)),
          matching_dishes: matches.slice(0, 3),
        });
      }
      results.sort((a, b) => {
        if (f.sort_by === "eta") return a.eta_minutes - b.eta_minutes;
        if (f.sort_by === "price" || f.sort_by === "spice")
          return compareDishes(f.sort_by)(a.matching_dishes[0], b.matching_dishes[0]);
        return b.rating - a.rating;
      });
      const limit = Math.min(Math.max(Math.trunc(f.limit ?? 5), 1), 50);
      return { city: profile.city, total_matches: results.length, restaurants: results.slice(0, limit) };
    },

    async menu(profile: Profile, restaurantId: string, f: { diet?: Diet; exclude_allergens?: Allergen[] } = {}) {
      const [r] = await db.query<Restaurant>(`SELECT ${RESTAURANT_COLUMNS} FROM restaurants WHERE id=$1`, [restaurantId]);
      if (!r) throw new AppError("NOT_FOUND", `No restaurant ${restaurantId}`, 404);
      const dishes = await db.query<Dish>("SELECT * FROM dishes WHERE restaurant_id=$1 ORDER BY id", [restaurantId]);
      const constraints = constraintsFor(profile, f);
      const items = [];
      const blocked = [];
      for (const d of dishes) {
        const reasons = violations(d, constraints);
        if (reasons.length) blocked.push({ dish_id: d.id, name: d.name, reasons });
        else items.push(toDishView(d, r, profile));
      }
      return { restaurant: restaurantView(r), deliverable: r.city === profile.city, items, blocked };
    },
  };
}

/** One word such as "biryani" is a dish, even though a restaurant is called "Biryani Express 31". */
function namesRestaurant(query: string, restaurant: string): boolean {
  const name = restaurant.toLowerCase();
  return query.includes(name) || (query.includes(" ") && name.startsWith(query));
}

function compareDishes(sort: SearchFilters["sort_by"]) {
  type D = ReturnType<typeof toDishView>;
  return (a: D, b: D) => {
    if (sort === "price") return a.price - b.price;
    if (sort === "eta") return a.eta_minutes - b.eta_minutes;
    if (sort === "spice") return b.spice_level - a.spice_level || b.rating - a.rating;
    return b.rating - a.rating || a.price - b.price;
  };
}
export type CatalogService = ReturnType<typeof catalogService>;
