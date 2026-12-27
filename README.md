# Twiggy Genie

[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/Kiran-yadav26/twiggy-genie)

**Live site:** not deployed yet. Use the button above (needs a free [Render](https://render.com) account and a [Neon](https://neon.tech) database), then put the URL here.

Order food from Twiggy by talking to it, from Genie (Twiggy's web agent) or from any MCP client.

- **Commerce API**: auth, profiles, search with filters and ETA, menus, carts, orders, an order simulator
- **MCP server**: `/mcp` (Streamable HTTP, per-user bearer token), 8 typed tools
- **Website**: browse and search restaurants, menus, cart with quantity controls, checkout (pay on delivery), order progress, cancel and reorder
- **Genie**: streaming chat, visible tool calls, live cart, order updates, voice input and spoken replies. Understands English, Hindi and Hinglish input and replies in English

One Node process serves all three. TypeScript, Express, Postgres (embedded PGlite when no `DATABASE_URL`), official MCP SDK.

## Run it

Needs Node 22.9 or newer.

```bash
npm install
npm run dev            # http://localhost:3000, seeds itself from data/
npm test               # unit and API tests
npm run test:e2e       # browser tests (first: npx playwright install chromium)
```

With no configuration Genie uses a **built-in parser instead of an LLM**. It handles common requests (several dishes at once, typos, cart edits, menus, reorder, tracking, cancelling) but not every phrasing.
With an LLM, the built-in parser also takes over if the model fails or is rate limited.
For real natural-language ordering, copy `.env.example` to `.env` and set `LLM_API_KEY`
(Gemini by default; for Groq or OpenRouter also set `LLM_BASE_URL` and `LLM_MODEL`).

## Get a test token

```bash
curl -s -X POST http://localhost:3000/api/eval/token \
  -H 'Content-Type: application/json' \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'
# {"token":"twg_..."}
```

This endpoint is **on in development and off in production**. If automated graders need it on a deployed server, set `EVAL_TOKEN_ENABLED=true` there, and set it back afterwards.

`diet` is `veg`, `jain`, `eggetarian` or `nonveg`. Each call creates a fresh user. You can also sign up in the web app and click **MCP token**.

## Connect an MCP client

**MCP Inspector**: `npx @modelcontextprotocol/inspector`, choose Streamable HTTP, URL `http://localhost:3000/mcp`, header `Authorization: Bearer <token>`.

**Cursor** (`.cursor/mcp.json`):

```json
{ "mcpServers": { "twiggy": { "url": "http://localhost:3000/mcp", "headers": { "Authorization": "Bearer <token>" } } } }
```

**Claude Desktop** (`claude_desktop_config.json`, through the `mcp-remote` bridge):

```json
{ "mcpServers": { "twiggy": { "command": "npx",
  "args": ["mcp-remote", "http://localhost:3000/mcp", "--header", "Authorization:${AUTH}"],
  "env": { "AUTH": "Bearer <token>" } } } }
```

| Tool | What it does |
| --- | --- |
| `search_restaurants` | Open restaurants in your city, only with dishes safe for you |
| `get_menu` | Safe dishes, plus blocked ones with reasons |
| `add_to_cart` | Add, set quantity (`mode: "set"`), remove (quantity 0) |
| `view_cart` | Items, total, ETA, warnings |
| `preview_order` | Validates the cart; returns a `confirmation_id` (5 minutes, single use) |
| `place_order` | Requires that id; above ₹2,000 also `confirm_high_value` |
| `track_order`, `cancel_order` | Status; cancel while `PLACED` or `ACCEPTED` |

## Guardrails (enforced in code)

- Allergen and diet checks run at search, add, preview and place. Restrictions said in chat ("no peanuts") are added on top of the profile.
- `place_order` consumes a confirmation id bound to the user, the exact cart and the address.
- Genie's model is never given `place_order`. Only Genie's own code calls it, after the user's "yes" (twice above ₹2,000).
- Restaurant descriptions are never returned by any endpoint or tool, so injected text cannot reach a model.

**Known limit:** for third-party MCP clients, the server cannot see what the user typed. It guarantees a fresh preview before every order and an extra flag above ₹2,000, but asking the user is up to that client.

## Evals

```bash
npm run eval              # all 40 intents; uses the LLM if LLM_API_KEY is set
npm run eval -- --rules   # rule-based baseline
```

Or on GitHub: add the secret `LLM_API_KEY`, then run the **Evals** workflow.

### Rule-based baseline (no LLM)

| Metric | Value |
| --- | --- |
| Model | built-in (no LLM) |
| Intents run | 40 |
| Task success | 40/40 (100.0%) |
| Of which impossible in the dataset (correct answer: order nothing) | 6 |
| Constraint violations | 0 |
| Average tool calls | 3.08 |
| Latency p50 / p95 | 92 ms / 168 ms |
| Tokens in / out | 0 / 0 |
| Cost (USD, at configured prices) | 0 (no LLM) |

Read these numbers with care: the parser was written with the sample intents in view, so they show the tool flow and guardrails work, not how well Genie understands new phrasing. Latency excludes any model call.

### LLM run

Not run yet. Add the results here after running the command above with a key.

### How success is judged

Grading reads the database, not the model's claims: every ordered or carted dish is re-checked against diet and allergens, totals against stated limits, and no order may exist before "yes". Some intents ask for food the dataset lacks in that city (for example chicken biryani in Delhi); for those, ordering nothing and saying so is the pass.

## Deploy

### Vercel

1. Create a Postgres database (for example at [Neon](https://neon.tech)) and copy its pooled connection string.
2. In Vercel: import this repo, keep the root directory and framework preset (Express) as detected, and add the environment variable `DATABASE_URL`. `LLM_API_KEY` is optional. Redeploy after changing variables.

`src/server.ts` is the entry point and `vercel.json` bundles `web/` and `data/` with it. Because Vercel runs no long-lived process, chat sessions are stored in the database, order statuses advance when requests arrive, live updates are polled every 2 seconds while the page is open, and Genie reaches the MCP tools inside the same process. Rate limits are counted per instance, so they are looser than on a single server.

### Render or Docker

`Dockerfile` and `render.yaml` are included. On Render: New > Blueprint, pick this repo, set `DATABASE_URL` (Neon or Supabase) and, optionally, `LLM_API_KEY`. Production refuses to start without a database unless `ALLOW_EPHEMERAL_DB=true`.

GitHub Pages cannot run this app: it only serves static files. If Pages is enabled for the repository, turn it off under Settings > Pages.

On Render or Docker run a single instance: chat sessions, rate limits and live order events are held in memory.

## End-to-end tests

```bash
npx playwright install chromium
npm run test:e2e
```

## Voice

Voice input uses the browser's speech recognition (Chrome, Edge, Safari) with English (India) or Hindi. It needs HTTPS or localhost and microphone permission. Where it isn't available, typing works as usual.

## Configuration

See `.env.example`. Values are validated at startup and a bad one stops the server with the variable's name. `ENFORCE_HOURS=true` also closes restaurants outside `open_hours` (IST); by default only `is_open` is used, so tests behave the same at any time of day. `EVAL_TOKEN_ENABLED` defaults to `false` when `NODE_ENV=production`, and `Dockerfile` and `render.yaml` set it to `false`.
