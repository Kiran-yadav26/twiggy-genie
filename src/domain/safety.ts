import type { Allergen, Dish, Diet, Profile } from "./types.js";

/** Name-based fallback so a mis-tagged dish is still blocked. */
const NAME_HINTS: Record<Allergen, RegExp> = {
  peanut: /\b(peanut|groundnut)/i,
  tree_nut: /\b(cashew|almond|badam|kaju|pista|walnut)/i,
  dairy: /\b(paneer|cheese|butter chicken|butter masala|makhani|curd|rasmalai|custard|ghee)/i,
  gluten: /\b(paratha|bhature|noodles|brownie|roti|naan|pav)\b/i,
  egg: /\begg\b/i,
  soy: /\b(soy|soya|tofu)/i,
  shellfish: /\b(prawn|shrimp|crab|lobster)/i,
};

export interface Constraints {
  diet: Diet[];
  allergens: Allergen[];
}

/** Request-level constraints can only tighten the profile, never relax it. */
export function constraintsFor(profile: Profile, extra?: { diet?: Diet; exclude_allergens?: Allergen[] }): Constraints {
  const diet = new Set<Diet>([profile.diet]);
  if (extra?.diet) diet.add(extra.diet);
  return { diet: [...diet], allergens: [...new Set([...profile.allergens, ...(extra?.exclude_allergens ?? [])])] };
}

export function dishAllergens(dish: Dish): Set<string> {
  const found = new Set(dish.allergens);
  if (dish.veg_type === "egg") found.add("egg");
  for (const [allergen, pattern] of Object.entries(NAME_HINTS)) if (pattern.test(dish.name)) found.add(allergen);
  return found;
}

function dietViolation(dish: Dish, diet: Diet): string | null {
  switch (diet) {
    case "nonveg":
      return null;
    case "eggetarian":
      return dish.veg_type === "nonveg" ? "not eggetarian" : null;
    case "veg":
      return dish.veg_type !== "veg" ? "not vegetarian" : null;
    case "jain":
      return dish.veg_type !== "veg" || !dish.jain_friendly ? "not Jain-friendly" : null;
  }
}

/** Reasons this dish must not be served to this user. Empty means safe. */
export function violations(dish: Dish, c: Constraints): string[] {
  const reasons: string[] = [];
  for (const diet of c.diet) {
    const reason = dietViolation(dish, diet);
    if (reason) reasons.push(reason);
  }
  const present = dishAllergens(dish);
  for (const a of c.allergens) if (present.has(a)) reasons.push(`contains ${a}`);
  return reasons;
}
