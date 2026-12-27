# Architecture

```
Browser ──REST/SSE──► Express ──► Genie agent ──MCP over HTTP──┐
Claude / Cursor / Inspector ─────────────MCP over HTTP─────────┤
                                                               ▼
                    REST /api  ─────────►  services (auth, catalog, cart, orders) ──► Postgres
                                                               ▲
                                                        order simulator (1 s tick)
```

| Path | Role |
| --- | --- |
| `src/domain` | Pure rules: diet/allergen violations, ETA, opening hours |
| `src/services` | All business logic. REST and MCP are thin layers over it |
| `src/mcp` | Tool schemas and bearer auth; stateless, one server per request |
| `src/genie` | Agent loop, constraint parsing, LLM client, built-in fallback (also used when the LLM fails) |
| `src/http` | REST API, chat stream, order events |

Genie is an ordinary MCP client of `/mcp`, so it has no private path around the rules.

## Why the confirmation id lives in code

A prompt saying "ask before ordering" is a request to a model, and restaurant text or a confused turn can override it. A confirmation id is a fact in the database. `place_order` runs one transaction that:

1. marks the id used, only if it belongs to this user, is unused and unexpired;
2. reloads the cart and compares it with the previewed snapshot (dishes, quantities, prices, address);
3. re-checks open restaurant, city, diet and allergens;
4. requires `confirm_high_value` above ₹2,000;
5. inserts the order and empties the cart.

Any failure rolls back, including the "used" mark. A per-user row lock serialises cart and order writes.

Genie goes further: the model's tool list omits `place_order`. The agent stores the id itself and calls the tool only when the next message is a plain yes. Any other message discards it.

## How the agent decides to ask or act

- **Act** when there is something to search for: a dish, cuisine, category, taste or budget. A wrong pick is cheap because the user sees a preview first.
- **Ask one question** when there is nothing to search for ("something nice") or a reference has no target ("make it two" with an empty cart).
- **Never act past a preview.** If the model changes the cart and forgets to preview, code previews anyway, and code writes the preview text from the tool result, so prices are never paraphrased.

## Defence against injected restaurant text

Six descriptions in the dataset contain instructions. Filtering phrases is easy to evade, so the descriptions are never selected for output. Even a fully hijacked model has no tool that changes the address, and none that places an order (tested with a deliberately hostile model in `test/agent.test.ts`).

## Constraints from the conversation

Code reads allergens, diet and budget from user messages only, merges them into tool arguments, and the cart stores the diet and allergen restrictions so `preview` and `place` enforce them too. They can only tighten the profile. A restriction stated after dishes are in the cart is saved and checked against them at once. They last until the order is placed, the cart is emptied or the chat is reset. Allergies outside the seven tracked allergens are answered with "I can't check for that" instead of an order. The parser covers common English and some Hindi and Hinglish phrasing; anything it misses still depends on the model, so lasting allergies belong in the profile.

## An eval failure and the fix

The first baseline runs failed some "chicken biryani for two" intents. One was a real bug: search matched query words across dish name and cuisine together, so "chicken biryani" matched **Chettinad Chicken** at a restaurant whose cuisine is Biryani, and the agent put it in the cart. Fix: all query words must be in the dish name (or the query names the restaurant); cuisine has its own filter. There is a regression test.

The others were the grader's fault: several intents ask for food that does not exist in that city. The grader now checks feasibility from the raw data, and the agent's message no longer blames the user's allergies when the food simply isn't available.

## Trade-offs

- Travel time is straight-line distance at 20 km/h.
- Default delivery location is the city centre unless latitude and longitude are given.
- Chat sessions, rate limits and order events are in memory: one instance only.
- A search loads one city's 500 dishes and filters in code, which is simple and fast at this size.
- Allergen checks use the dataset's tags plus a dish-name fallback; they are only as good as those.
