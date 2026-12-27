/**
 * The built-in (no LLM) brain. It drives the same tools through the same agent loop, so Genie works
 * without an API key and keeps working if the model is down or rate limited.
 */
import { readFileSync } from "node:fs";
import { isNegatedAction, isNo, isYes, statedAllergens, statedBudget, statedDiet, withoutRestrictions } from "./constraints.js";
import type { ChatMessage, Completion, Model, ToolCall } from "./llm.js";
import { excluding, findItems, fixSpelling, NOT_SOLD, toNumber, type Item } from "./menu-words.js";
import { normalize } from "./text.js";

const CUISINES: [RegExp, string][] = [
  [/north indian|punjabi/, "north indian"], [/south indian/, "south indian"], [/chinese/, "chinese"],
  [/sea ?food/, "seafood"], [/healthy|diet food|low calorie/, "healthy"], [/street food|chaat\b/, "street food"],
];

interface Result {
  name: string;
  args: any;
  data: any;
  error?: { code: string; message: string };
}

function results(messages: ChatMessage[]): Result[] {
  const calls = new Map<string, ToolCall>();
  const out: Result[] = [];
  for (const m of messages) {
    for (const c of m.tool_calls ?? []) calls.set(c.id, c);
    // Only our own calls: after an LLM failure mid-turn, its half-finished calls don't fit these steps.
    const call = m.role === "tool" && m.tool_call_id!.startsWith("rule_") ? calls.get(m.tool_call_id!) : undefined;
    if (call) {
      const data = JSON.parse(m.content!);
      out.push({ name: call.function.name, args: JSON.parse(call.function.arguments || "{}"), data, error: data.error });
    }
  }
  return out;
}

/** The numbered options shown for a search: up to two dishes per restaurant, six in all. */
const optionsFrom = (restaurants: any[]) =>
  restaurants.flatMap((r: any) => r.matching_dishes.slice(0, 2).map((d: any) => ({ ...d, restaurant: r.name }))).slice(0, 6);

/** The most recent list shown to the user, so "the second one" has something to point at. */
function lastOptions(messages: ChatMessage[]): { dish_id: string; name: string }[] {
  for (const r of results(messages).reverse()) {
    if (r.name === "search_restaurants" && r.data.restaurants?.length) return optionsFrom(r.data.restaurants);
    if (r.name === "get_menu" && r.data.items?.length) return r.data.items.slice(0, 10);
  }
  return [];
}

const RESTAURANTS = (JSON.parse(readFileSync(new URL("../../data/restaurants.json", import.meta.url), "utf8")) as { name: string }[])
  .map((r) => r.name.toLowerCase())
  .sort((a, b) => b.length - a.length);
const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** A restaurant the user named, including one that doesn't exist ("order from Spice House 7"). */
const restaurantIn = (text: string) =>
  RESTAURANTS.find((name) => new RegExp(`\\b${escapeRegex(name)}\\b`).test(text)) ??
  text.match(/\b(?:from|menu of|menu for) ([a-z]+ [a-z]+ \d{1,3})\b/)?.[1];

const short = (name: string) => name.toLowerCase().replace(/ \(.*\)$/, "");

export function ruleModel(): Model {
  let counter = 0;
  const calls = (list: [string, object][]): Completion => ({
    content: "",
    toolCalls: list.map(([name, args]) => ({
      id: `rule_${Date.now()}_${++counter}`, type: "function", function: { name, arguments: JSON.stringify(args) },
    })),
    usage: { input: 0, output: 0 },
  });
  const call = (name: string, args: object = {}) => calls([[name, args]]);

  return {
    name: "built-in (no LLM)",
    async complete(messages, _tools, onText) {
      const say = (content: string): Completion => {
        onText(content);
        return { content, toolCalls: [], usage: { input: 0, output: 0 } };
      };
      const start = messages.map((m) => m.role).lastIndexOf("user");
      const raw = messages[start].content ?? "";
      const text = fixSpelling(normalize(raw));
      const done = results(messages.slice(start + 1));
      const earlier = messages.slice(0, start);
      const last = done.at(-1);
      const failed = () => say(last!.error!.message);
      /** Something the customer must hear alongside the tool calls. */
      const note = (content: string, completion: Completion): Completion => {
        onText(content);
        return { ...completion, content };
      };
      const items = findItems(text);
      const has = (re: RegExp) => re.test(text);

      // ---------- small talk and help ----------
      if (has(/^(hi+|hello|hey|namaste|yo|good (morning|afternoon|evening))( genie| there| ji| bhai)?$/))
        return say("Hi! Tell me what you'd like to eat, or say \"show restaurants\".");
      if (has(/^(thanks|thank you|shukriya)\b/)) return say("You're welcome. Enjoy your meal!");
      if (has(/^(bye|bas|bas itna hi|that's all|nothing)$/)) return say("Okay. I'm here when you're hungry.");
      if (has(/\bhelp\b|what can you do|kya kar sakte/))
        return say("I can find food, add several dishes at once, change your cart, show menus, place, track, cancel and repeat orders.");
      if (has(/\baddress\b/) && has(/change|update|badal|wrong/))
        return say("For safety I don't change addresses from chat. Use the Profile button to update it.");
      if (has(/\b(refund|complaint|not delivered|wrong order|cold food|missing item)\b/))
        return say("Sorry about that. I can't process refunds or complaints here. Please contact Twiggy support with your order id.");

      if (has(/^(never ?mind|leave it|forget it|i don't want (that|it|this)|no thanks|rehne do|chodo)$/))
        return say("Okay. Nothing is ordered without your yes. Tell me if you want something else.");
      if (has(/\b(weather|joke|news|movie|cricket|score)\b|\d+ ?[+*/] ?\d+|who are you|your name/))
        return say("I'm Genie, and I only help with food on Twiggy. What would you like to eat?");

      if (isNegatedAction(raw) && !items.length) return say("Okay, I won't. Nothing has changed.");

      // The last reply asked whether to empty a cart from another restaurant.
      const asked = earlier.filter((m) => m.role === "assistant" && m.content).at(-1)?.content ?? "";
      if (/empty it and add/i.test(asked) && (isYes(raw) || /^(replace|replace it|replace cart)$/.test(text))) {
        const blocked = results(earlier).filter((r) => r.name === "add_to_cart" && r.error?.code === "DIFFERENT_RESTAURANT").at(-1);
        if (blocked) {
          if (!done.length) return call("add_to_cart", { ...blocked.args, replace_cart: true });
          return last!.error ? failed() : say("");
        }
      }
      if (/empty it and add/i.test(asked) && isNo(raw)) return say("Okay, your cart stays as it is.");
      if (/Say a number/.test(asked) && isYes(raw)) return say("Which one? Say its number.");
      if (/^(no|nope|nah|nahi|no thanks|no thank you)$/.test(text)) return say("Okay. Tell me if you want something else.");
      const conflict = () => say(`Your cart has dishes from another restaurant. Should I empty it and add this instead? (yes / no)`);
      if (last?.error?.code === "DIFFERENT_RESTAURANT") return conflict();

      // Only a restriction, no request: confirm it was heard.
      const stated = [...statedAllergens(raw).map((a) => a.replace("_", " ")), ...(statedDiet(raw) ? [`${statedDiet(raw)} only`] : [])];
      if (stated.length && !items.length && !has(/\b(food|meal|lunch|dinner|breakfast|snacks?|khana)\b/) && !/[a-z]/.test(fixSpelling(withoutRestrictions(raw))
        .replace(/\b(i|am|i'm|im|a|an|to|my|me|have|has|please|also|and|the|is|allergy|allergic|intolerant|lactose|vegetarian|vegan|veg|jain|only|eat|don't|dont|can't|cannot|give|gives|mujhe|hai|se|no)\b/g, "")))
        return say(`Noted: I'll avoid ${stated.join(", ")} for this order. What would you like?`);

      // ---------- orders ----------
      if (has(/what did i (order|eat)|order history|(my )?(past|previous|recent) orders?|my orders/)) {
        if (!done.length) return call("track_order");
        if (done[0].error) return say("You haven't ordered anything yet.");
        const o = done[0].data;
        return say(`Your latest order was ${o.items.map((i: any) => `${i.quantity} × ${i.name}`).join(", ")} from ${o.restaurant_name}, ₹${o.total} (${o.status.replaceAll("_", " ")}). Say "reorder" to get it again. The Orders tab has the full list.`);
      }
      // "cancel it" is about the order only when there's no cart it could mean.
      if (has(/^(please )?cancel( it| this| that| kar do| karo)?$/)) {
        if (!done.length) return call("view_cart");
        if (done.length === 1 && done[0].data.items.length)
          return say(`You have items in your cart. Say "clear my cart" to drop them, or "cancel my order" for a placed order.`);
        if (done.length === 1) return call("track_order");
        if (done.length === 2 && !last!.error) return call("cancel_order", { order_id: last!.data.order_id });
        return last!.error ? failed() : say(`Order ${last!.data.order_id} is cancelled.`);
      }
      if (has(/\bcancel\b/) && has(/order/)) {
        if (!done.length) return call("track_order");
        if (last!.name === "track_order" && !last!.error) return call("cancel_order", { order_id: last!.data.order_id });
        return last!.error ? failed() : say(`Order ${last!.data.order_id} is cancelled.`);
      }
      if (has(/\breorder\b|order again|same order|repeat (my |the )?(last )?order|last order|pichla order|wahi (order|khana)|same again/) &&
        !has(/where|status|track|kahan|\bkab\b|what (was|is)|show/)) {
        if (!done.length) return call("view_cart");
        if (done[0].data.items.length)
          return say(`Your cart already has items. Say "clear my cart" first, then "reorder".`);
        if (done.length === 1) return call("track_order");
        if (done[1].error) return say(done[1].error.message);
        if (done.length === 2)
          return calls(done[1].data.items.map((i: any) => ["add_to_cart", { dish_id: i.dish_id, quantity: i.quantity, mode: "set" }]));
        return last!.error ? failed() : say("");
      }
      if (has(/\btrack\b|where('s| is)\b.*\b(order|food)|order (status|kahan|where)|status of|\bstatus\b|kitna time|kab (aayega|tak)|how long/) && !items.length) {
        if (!done.length) return call("track_order");
        return last!.error ? failed() : say(`Order ${last!.data.order_id} from ${last!.data.restaurant_name} is ${last!.data.status.replaceAll("_", " ")}.`);
      }

      // ---------- cart ----------
      if (has(/(clear|empty|delete|reset)\b.*\bcart|cart\b.*(khali|clear|empty|delete)|remove (everything|all)|sab (hata|remove)/)) {
        if (!done.length) return call("view_cart");
        const lines = done[0].data.items;
        if (done.length === 1 && lines.length)
          return calls(lines.map((i: any) => ["add_to_cart", { dish_id: i.dish_id, quantity: 0, mode: "set" }]));
        return say("Your cart is empty now.");
      }
      if (has(/\b(checkout|check out|place (the |my |this )?order|order (it|this|kar do|karo|place)$|confirm (the |my )?order|buy (it|now))\b/) && !items.length) {
        if (!done.length) return call("view_cart");
        if (!done[0].data.items.length) return say("Your cart is empty. What should I add?");
        return done.length === 1 ? call("preview_order") : say("");
      }
      if (has(/\b(show|view|see|check|what('s| is) in)\b.*\b(cart|basket|total|bill)\b|\b(cart|total|bill)\b.*\b(show|kya|kitna)\b|^(my )?cart$/)) {
        if (!done.length) return call("view_cart");
        const c = done[0].data;
        if (!c.items.length) return say("Your cart is empty.");
        return say(`${c.items.map((i: any) => `• ${i.quantity} × ${i.name}: ₹${i.line_total}`).join("\n")}\nTotal ₹${c.total} (${c.restaurant_name}). Say \"checkout\" to order.`);
      }

      const spiceEdit = !items.length && has(/\b(less|more) spicy\b|milder|spicier|kam (spicy|teekha)|zyada (spicy|teekha)/);
      const swap = has(/\b(swap|replace|change|badal)/) || (spiceEdit && results(earlier).some((r) => r.name === "add_to_cart" && !r.error));
      const remove = has(/\b(remove|delete|hata|hatao|nikalo|nikal)\b|hata do|\bcancel\b/);
      const addMore = items.length > 0 && !swap && !remove && has(/\b(add|also|bhi|one more|ek aur|aur ek|more|another)\b/);
      const oneMore = has(/\b(one|ek) (more|aur)\b|\b(aur|more) (ek|one)\b|add (another|one more)|increase (the )?(quantity|qty)/) && !items.length;
      const listShown = /Say a number/.test(earlier.filter((m) => m.role === "assistant" && m.content).at(-1)?.content ?? "");
      const bare = !listShown && /^\d{1,2}$/.test(text) ? text : undefined;
      const setQty = text.match(/\b(?:make (?:it|that|them)|isko|quantity(?: to)?) (\d+|one|two|three|four|five|six|ten|ek|do|teen|char|paanch)\b/)?.[1] ?? bare;
      if ((swap || remove || oneMore || setQty) && !addMore) {
        if (!done.length) return call("view_cart");
        const cart = done[0].data;
        if (!cart.items.length) return say("What would you like me to order? Your cart is empty.");
        const ordinal = remove ? [/\b(first|1st|pehla)\b/, /\b(second|2nd|doosra|dusra)\b/, /\b(third|3rd|teesra)\b/].findIndex((re) => re.test(text)) : -1;
        const target = cart.items[ordinal] ?? cart.items.find((i: any) => items.some((x) => short(i.name).includes(x.query))) ??
          cart.items.find((i: any) => text.split(/\W+/).some((w) => w.length > 3 && short(i.name).includes(w))) ??
          // A dish was named but isn't there: never touch a different one instead.
          ((swap ? items.length > 1 : items.length > 0) ? undefined : cart.items.at(-1));
        if (!target) return say(`${items[0].query} isn't in your cart. Say "show cart" to see what is.`);
        const update = (quantity: number) => call("add_to_cart", { dish_id: target.dish_id, quantity, mode: "set" });
        const after = () => (last!.error ? failed() : say("Cart updated."));
        if (!swap) {
          const takeOne = ordinal < 0 && has(/\b(remove|hata\w*|nikal\w*) (one|1|ek)\b|\b(one|ek) (less|kam)\b/);
          const quantity = setQty ? toNumber(setQty) : oneMore ? target.quantity + 1 : takeOne ? target.quantity - 1 : 0;
          if (quantity === undefined) return say("How many would you like?");
          if (quantity > 50) return say("I can add at most 50 of one dish. How many would you like?");
          return done.length === 1 ? update(quantity) : after();
        }
        if (done.length === 1) return call("get_menu", { restaurant_id: cart.restaurant_id });
        if (done.length === 2) {
          if (done[1].error) return failed();
          const wanted = items.find((x) => !short(target.name).includes(x.query))?.query;
          const next = (done[1].data?.items ?? [])
            .filter((d: any) => short(d.name) !== short(target.name))
            .filter((d: any) => !wanted || short(d.name).includes(wanted))
            .filter((d: any) => !has(/less spicy|milder|not so spicy|kam (spicy|teekha)/) || d.spice_level < target.spice_level)
            .filter((d: any) => !has(/more spicy|spicier|zyada (spicy|teekha)/) || d.spice_level > target.spice_level)
            .sort((a: any, b: any) => b.rating - a.rating)[0];
          if (!next) return say(`I couldn't find a safe replacement for ${target.name} on this menu.`);
          return call("add_to_cart", { dish_id: next.dish_id, quantity: target.quantity, mode: "set" });
        }
        if (done.length === 3 && !last!.error) return update(0);
        return after();
      }

      // ---------- picking from a list ----------
      const picks: [RegExp, number][] = [[/\b(first|1st|pehla|number 1)\b|^1$/, 0], [/\b(second|2nd|doosra|dusra|number 2)\b|^2$/, 1], [/\b(third|3rd|teesra|number 3)\b|^3$/, 2], [/\b(fourth|4th|number 4)\b|^4$/, 3], [/\b(fifth|5th|number 5)\b|^5$/, 4], [/\b(sixth|6th|number 6)\b|^6$/, 5]];
      const pick = picks.find(([re]) => re.test(text))?.[1];
      const another = has(/\b(something else|another (one|option)|different|kuch aur|aur kuch|other option)\b/);
      if ((pick !== undefined || another) && !items.length) {
        const options = lastOptions(earlier);
        if (!done.length && options.length) {
          const inCart = results(earlier).filter((r) => r.name === "add_to_cart" && !r.error).map((r) => r.args.dish_id);
          const choice = pick !== undefined ? options[pick] : options.find((o) => !inCart.includes(o.dish_id));
          if (choice) return call("add_to_cart", { dish_id: choice.dish_id, mode: "set" });
        }
        if (done.length) return last!.error ? failed() : say("");
        return say("I don't have a list to pick from yet. What are you craving?");
      }

      // ---------- menus and browsing ----------
      const named = restaurantIn(text);
      if (named && has(/\bmenu\b|kya (hai|milta)|what.*(have|serve)/)) {
        if (!done.length) return call("search_restaurants", { query: named, limit: 1 });
        const found = done[0].data.restaurants?.[0];
        if (!found) return say(`I couldn't find "${named}" open in your city.`);
        if (done.length === 1) return call("get_menu", { restaurant_id: found.restaurant_id });
        return say(`${found.name}:\n${last!.data.items.slice(0, 10).map((d: any, i: number) => `${i + 1}. ${d.name}: ₹${d.price}`).join("\n")}\nSay a number to add one.`);
      }

      const cuisine = CUISINES.find(([re]) => re.test(text))?.[1];
      const category = has(/dessert|sweet|meetha/) ? "dessert" : has(/\blight\b|halka/) ? "light" : undefined;
      const unspicy = has(/(less|not|no|don't want|dont want|without)\b[a-z' ]{0,18}(spicy|teekha|tikha)|(spicy|teekha|tikha) (nahi|mat)|kam (spicy|teekha)/);
      const spicy = has(/spicy|teekha|tikha/) && !unspicy;
      const mild = unspicy || has(/\bmild\b/);
      const cheap = has(/cheap|sasta|lowest price|budget friendly/);
      const fast = has(/fast|quick|jaldi|fatafat/);
      const budget = statedBudget(text) ?? undefined;
      const eta = text.match(/(\d{2,3}) ?min/)?.[1];
      const ordering = has(/\b(order|add|mangao|get me|chahiye|send|bring|buy)\b/);
      let browse = has(/\b(show|list|suggest|recommend|options|which|what('s| is| are| can| should| do)?|do you (have|sell)|restaurants?|dikhao|batao|kya (hai|milega|khau|khaun))\b/) &&
        !has(/\b(order|add|mangao|get me)\b/);
      const meal = has(/\b(lunch|dinner|breakfast|snacks?|food|meal|khana|bhookh|hungry|best|popular|anything|whatever|kuch bhi|cheap\w*)\b/);
      const vegOnly = has(/\bveg\b/) && !has(/non ?-?veg/);
      const nonVeg = has(/non ?-?veg/);

      // "I'm hungry" or "anything good" gives nothing to choose by, so show options instead of picking.
      if (!ordering && meal && !items.length && !(cuisine || category || spicy || mild || budget || eta || vegOnly || nonVeg || named) &&
        !has(/\b(lunch|dinner|breakfast|jain|gluten|dairy)\b/)) browse = true;
      const filters = {
        cuisine, category,
        veg_only: vegOnly || undefined,
        min_spice: spicy ? 4 : undefined,
        max_spice: mild ? 2 : undefined,
        max_eta_minutes: eta ? Number(eta) : undefined,
        sort_by: cheap ? "price" : fast ? "eta" : undefined,
      };
      const add = (dishId: string, quantity: number): [string, object] =>
        ["add_to_cart", { dish_id: dishId, quantity, mode: "set" }];
      const { refused } = excluding(withoutRestrictions(text));
      const allowed = (name: string) => !refused.some((r) => name.toLowerCase().includes(r));
      if (items.some((i) => (i.quantity ?? 1) > 50)) return say("I can add at most 50 of one dish. How many would you like?");

      if (has(/\busual\b/)) {
        const id = messages[0].content?.match(/\[(D\d{4})\]/)?.[1];
        if (!done.length) return id ? calls([add(id, 1)]) : say("You have no past orders yet, so there's no usual. What would you like today?");
        return last!.error ? failed() : say("");
      }

      const soldOut = text.match(NOT_SOLD)?.[0];
      if (soldOut && !items.length) {
        if (!done.length) return call("search_restaurants", { limit: 3 });
        const options = optionsFrom(done[0].data.restaurants).map((d: any, i: number) => `${i + 1}. ${d.name} (₹${d.price})`);
        return say(`No restaurant here sells ${soldOut}. You could try:\n${options.join("\n")}\nSay a number to add one.`);
      }

      const attributes = cuisine || category || spicy || mild || cheap || fast || budget || eta || vegOnly || nonVeg || named;
      if (!items.length && !attributes && !browse && !meal)
        return say("Happy to help. What are you in the mood for: a dish or cuisine, and any budget?");

      // Several dishes: find one restaurant that has as many of them as possible.
      if (items.length > 1 && !addMore) return multi(items, { filters, budget, done, call, calls, say, add, note });

      const item: Item | undefined = items[0];
      const quantity = item?.quantity ?? toNumber(text.match(/\b(?:for|order) (\w+)\b/)?.[1] ?? "") ?? 1;
      const search = {
        ...filters,
        query: named ?? item?.query ?? (nonVeg ? "chicken" : undefined),
        max_price: budget ? Math.floor(budget / quantity) : undefined,
        limit: browse ? 5 : 3,
      };
      // Adding to a cart never changes restaurant: it uses the cart's own menu.
      if (addMore) {
        if (!done.length) return call("view_cart");
        const cart = done[0].data;
        if (cart.restaurant_id) {
          if (done.length === 1) return call("get_menu", { restaurant_id: cart.restaurant_id });
          if (done.length === 2) {
            if (last!.error) return failed();
            const missing: string[] = [];
            const adds: [string, object][] = [];
            for (const wanted of items) {
              const match = (last!.data?.items ?? []).filter((d: any) => d.name.toLowerCase().includes(wanted.query))
                .sort((a: any, b: any) => Number(cart.items.some((i: any) => i.dish_id === b.dish_id)) -
                  Number(cart.items.some((i: any) => i.dish_id === a.dish_id)) || b.rating - a.rating)[0];
              if (match) adds.push(["add_to_cart", { dish_id: match.dish_id, quantity: wanted.quantity ?? 1 }]);
              else missing.push(wanted.query);
            }
            if (!adds.length)
              return say(`${cart.restaurant_name} doesn't have a safe "${missing.join('", "')}". Say "clear my cart" to order from somewhere else.`);
            if (!missing.length) return calls(adds);
            return note(`${cart.restaurant_name} doesn't have: ${missing.join(", ")}.`, calls(adds));
          }
          return last!.error ? failed() : say("");
        }
        if (items.length > 1) return multi(items, { filters, budget, done: done.slice(1), call, calls, say, add, note });
      }
      const searches = done.filter((r) => r.name === "search_restaurants");
      if (!searches.length) return call("search_restaurants", search);
      const found = searches.at(-1)!;
      const list = (found.data?.restaurants ?? [])
        .map((r: any) => ({ ...r, matching_dishes: r.matching_dishes.filter((d: any) => allowed(d.name)) }))
        .filter((r: any) => r.matching_dishes.length);
      if (last!.name === "add_to_cart") return last!.error ? failed() : say("");
      if (list.length) {
        const options = optionsFrom(list).map((d: any, i: number) =>
          `${i + 1}. ${d.name}: ₹${d.price}, ${d.restaurant}, ${d.eta_minutes} min`);
        if (searches.length === 1 && !browse) return calls([add(list[0].matching_dishes[0].dish_id, quantity)]);
        const asked = item?.query ?? (category === "dessert" ? "desserts" : category ?? cuisine ?? "that");
        const intro = searches.length > 1
          ? `I couldn't find "${asked}" in your city within your limits. Other options:`
          : "Here are some options:";
        return say(`${intro}\n${options.join("\n")}\nSay a number and I'll add it.`);
      }
      if (searches.length === 1 && (item || category || cuisine))
        return call("search_restaurants", { ...search, query: undefined, category: undefined, cuisine: undefined });
      return say("I couldn't find anything that fits all of that safely. Could you relax the price, time or cuisine?");
    },
  };
}

function multi(items: Item[], ctx: {
  filters: object;
  budget?: number;
  done: Result[];
  call: (name: string, args: object) => Completion;
  calls: (list: [string, object][]) => Completion;
  say: (content: string) => Completion;
  add: (dishId: string, quantity: number) => [string, object];
  note: (content: string, completion: Completion) => Completion;
}): Completion {
  const { done, say } = ctx;
  if (!done.length)
    return ctx.calls(items.map((i) => ["search_restaurants", { ...ctx.filters, query: i.query, limit: 20 }]));
  if (done.some((r) => r.name === "add_to_cart")) return say(done.find((r) => r.error)?.error?.message ?? "");

  const found = items.map((item, n) => ({ item, restaurants: done[n]?.data?.restaurants ?? [] }));
  const coverage = new Map<string, number>();
  for (const f of found)
    for (const r of f.restaurants) coverage.set(r.restaurant_id, (coverage.get(r.restaurant_id) ?? 0) + 1);
  const best = [...coverage].sort((a, b) => b[1] - a[1])[0]?.[0];
  if (!best) return say(`${items.map((i) => i.query).join(" and ")}: not available in your city within your limits. Say "show restaurants" to see what is.`);

  const adds: [string, object][] = [];
  const missing: string[] = [];
  for (const f of found) {
    const restaurant = f.restaurants.find((r: any) => r.restaurant_id === best);
    if (restaurant) adds.push(ctx.add(restaurant.matching_dishes[0].dish_id, f.item.quantity ?? 1));
    else missing.push(f.item.query);
  }
  if (missing.length)
    return ctx.note(`No single restaurant has everything, so I left out: ${missing.join(", ")}.`, ctx.calls(adds));
  return ctx.calls(adds);
}
