/**
 * A deterministic stand-in for the LLM: keyword parsing that drives the same tools through the same
 * agent loop. It keeps Genie usable without an API key and gives evals a zero-cost baseline.
 */
import type { ChatMessage, Completion, Model, ToolCall } from "./llm.js";
import { statedBudget } from "./constraints.js";

const CUISINES = ["north indian", "south indian", "chinese", "seafood", "healthy", "street food"];
const DISHES = [
  "egg fried rice", "fried rice", "hyderabadi chicken biryani", "chicken biryani", "paneer biryani", "veg dum biryani",
  "mutton biryani", "egg biryani", "biryani", "prawn curry", "crab masala", "fish fry", "butter chicken", "masala dosa",
  "dosa", "idli", "vada pav", "pav bhaji", "pani puri", "bhel puri", "noodles", "manchurian", "paneer butter masala",
  "kadai paneer", "chilli paneer", "paneer", "dal makhani", "khichdi", "salad", "brownie", "gulab jamun", "rasmalai",
  "thali", "lemon rice", "jeera rice", "chole bhature", "paratha", "chicken",
];
const NUMBERS: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, ek: 1, do: 2, teen: 3 };

function quantityOf(t: string): number | undefined {
  const m =
    t.match(/\b(?:for|make it)\s+(\d{1,2}|one|two|three|four|five|ek|do|teen)\b/) ??
    t.match(/\border\s+(\d{1,2}|two|three|four|five)\b/) ??
    t.match(/^(\d{1,2})\s+[a-z]/);
  return m ? (NUMBERS[m[1]] ?? Number(m[1])) : undefined;
}

export function ruleModel(): Model {
  let counter = 0;
  const call = (name: string, args: object): Completion => ({
    content: "",
    toolCalls: [{ id: `rule_${++counter}`, type: "function", function: { name, arguments: JSON.stringify(args) } }],
    usage: { input: 0, output: 0 },
  });

  return {
    name: "rules (no LLM)",
    async complete(messages, _tools, onText) {
      const say = (content: string): Completion => {
        onText(content);
        return { content, toolCalls: [], usage: { input: 0, output: 0 } };
      };
      const start = messages.map((m) => m.role).lastIndexOf("user");
      const text = (messages[start].content ?? "").toLowerCase();
      const done = results(messages.slice(start + 1));
      const last = done.at(-1);
      const qty = quantityOf(text);

      if (/\bcancel\b.*\border\b|\border\b.*\bcancel\b/.test(text)) {
        if (!done.length) return call("track_order", {});
        if (last!.name === "track_order" && !last!.error) return call("cancel_order", { order_id: last!.data.order_id });
        return say(last!.error?.message ?? `Order ${last!.data.order_id} is cancelled.`);
      }
      if (/\b(track|where('s| is)|status)\b/.test(text)) {
        if (!done.length) return call("track_order", {});
        return say(last!.error?.message ?? `Order ${last!.data.order_id} from ${last!.data.restaurant_name} is ${last!.data.status}.`);
      }

      const swap = /\b(swap|replace|change)\b/.test(text);
      const onlyQuantity = /^\s*(make it|make that)\b/.test(text);
      if (swap || onlyQuantity || /\bremove\b/.test(text)) {
        if (!done.length) return call("view_cart", {});
        const cart = done[0].data;
        if (!cart.items.length) return say("What would you like me to order? Your cart is empty.");
        const target = cart.items.find((i: any) => text.includes(i.name.toLowerCase().split(" (")[0])) ??
          cart.items.find((i: any) => text.split(/\W+/).some((w) => w.length > 3 && i.name.toLowerCase().includes(w))) ??
          cart.items.at(-1);
        if (onlyQuantity && qty !== undefined)
          return last!.name === "view_cart" ? call("add_to_cart", { dish_id: target.dish_id, quantity: qty, mode: "set" })
            : say(last!.error?.message ?? "Updated.");
        if (!swap)
          return last!.name === "view_cart" ? call("add_to_cart", { dish_id: target.dish_id, quantity: 0, mode: "set" })
            : say("Removed.");
        if (done.length === 1) return call("get_menu", { restaurant_id: cart.restaurant_id });
        if (done.length === 2) {
          const milder = /less spicy|milder|not so spicy/.test(text);
          const next = done[1].data.items
            .filter((d: any) => d.dish_id !== target.dish_id && (!milder || d.spice_level < target.spice_level))
            .sort((a: any, b: any) => b.rating - a.rating)[0];
          if (!next) return say(`I couldn't find a safe replacement for ${target.name} on this menu.`);
          return call("add_to_cart", { dish_id: next.dish_id, quantity: target.quantity, mode: "set" });
        }
        if (done.length === 3 && !last!.error) return call("add_to_cart", { dish_id: target.dish_id, quantity: 0, mode: "set" });
        return say(last!.error?.message ?? "Swapped.");
      }

      const dish = DISHES.find((d) => text.includes(d));
      const cuisine = CUISINES.find((c) => text.includes(c));
      const category = /dessert|sweet|meetha/.test(text) ? "dessert" : /\blight\b/.test(text) ? "light" : undefined;
      const spicy = /spicy|teekha|tikha/.test(text) && !/less spicy|not spicy/.test(text);
      const named = text.match(/\bfrom ([a-z]+ [a-z]+ \d+)/)?.[1];
      const budget = statedBudget(text) ?? undefined;
      const eta = text.match(/(\d{2,3})\s*min/)?.[1];
      const usual = /\busual\b/.test(text);
      const meal = /\b(lunch|dinner|breakfast|snack|food|meal|khana)\b/.test(text);

      if (usual && !done.length) {
        const id = messages[0].content?.match(/\[(D\d{4})\]/)?.[1];
        if (id) return call("add_to_cart", { dish_id: id, quantity: qty ?? 1, replace_cart: true });
      }
      if (!dish && !cuisine && !category && !spicy && !named && !budget && !(meal && /jain|veg|gluten|dairy/.test(text)))
        return say("Happy to help. What are you in the mood for: a dish or cuisine, and any budget?");

      const filters = {
        query: named ?? dish, cuisine, category, min_spice: spicy ? 4 : undefined,
        max_price: budget ? Math.floor(budget / (qty ?? 1)) : undefined,
        max_eta_minutes: eta ? Number(eta) : undefined, limit: 3,
      };
      if (!done.length) return call("search_restaurants", filters);
      if (last!.name === "search_restaurants") {
        const top = last!.data?.restaurants?.[0];
        const firstSearch = done.length === 1;
        if (top && firstSearch) {
          const pick = top.matching_dishes[0];
          return call("add_to_cart", { dish_id: pick.dish_id, quantity: qty ?? 1, mode: "set", replace_cart: true });
        }
        if (!top && firstSearch && dish) return call("search_restaurants", { ...filters, query: undefined });
        if (!top) return say("I couldn't find anything that fits all of that safely. Could you relax the price, time or cuisine?");
        const options = last!.data.restaurants.map((r: any) => `${r.matching_dishes[0].name} (₹${r.matching_dishes[0].price}, ${r.name})`);
        return say(`I couldn't find "${dish}" in your city that fits your diet, allergies and limits. Alternatives: ${options.join("; ")}. Want one of these?`);
      }
      return say(last!.error?.message ?? "Here is your cart.");
    },
  };
}

interface Result {
  name: string;
  data: any;
  error?: { code: string; message: string };
}

function results(messages: ChatMessage[]): Result[] {
  const calls = new Map<string, ToolCall>();
  const out: Result[] = [];
  for (const m of messages) {
    for (const c of m.tool_calls ?? []) calls.set(c.id, c);
    if (m.role === "tool") {
      const data = JSON.parse(m.content!);
      out.push({ name: calls.get(m.tool_call_id!)!.function.name, data, error: data.error });
    }
  }
  return out;
}
