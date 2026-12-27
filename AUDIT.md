# Audit report (27 December 2026)

## Issues found and fixed

| Severity | Issue | Root cause | Fix |
| --- | --- | --- | --- |
| Critical | A diet or allergy stated after dishes were already in the cart could be ordered anyway | Restriction applied to search and add, not to checkout | `preview_order` takes and saves the restriction and blocks the order |
| Critical | Some allergy wordings were missed ("all nuts", "don't eat ...", vegan, unknown allergens) | Narrow parser | Wider parsing; an unrecognised allergy refuses instead of guessing |
| High | A doubtful "yes" (question, negation, extra words) could confirm an order | Loose yes check | Strict confirmation |
| High | Adding a dish could switch restaurant and empty the cart without asking | Parser passed `replace_cart` itself | Genie asks first |
| High | "Don't cancel", "cancel it" during preview and "where is my last order" did the wrong thing | Intent order and negation | Negation handling, narrower intents |
| High | A model failure mid-turn could report a false cancellation | Fallback read the other model's tool results | Fallback reads only its own |
| High | Rate limit could be bypassed with a forged `X-Forwarded-For` | Proxy always trusted | `TRUST_PROXY`, default 0; per-account login limit |
| High | Vulnerable `zod` 3 dependency (GHSA-mrhx-c7xc-m3w5) | Old major version | Upgraded to zod 4; `npm audit` reports 0 |
| High | Two instances starting on an empty database could crash (found by CI) | Concurrent `CREATE TABLE` | Advisory lock around schema setup |
| Medium | Production could start with data only in memory | No check | Refuses without `DATABASE_URL` unless `ALLOW_EPHEMERAL_DB=true` |
| Medium | Search for one word ("biryani") could match a restaurant name instead of dishes | Loose name match | Stricter match |
| Medium | Dishes left out of a multi-dish request were not mentioned; removing an absent dish removed something else | Missing handling | Genie says what was left out; removes nothing |
| Low | Previous account's chat and cart stayed in the page after logout; 401 logged on first visit | Page state not cleared | Cleared; `/api/session` |

Also merged, from the earlier audit pull request already on `main`: config validation, security headers, search input limits, session cap, stream error handling, Hindi words, voice controls, Playwright tests and CI.

## Tests run on the merged code

| Check | Result |
| --- | --- |
| `npm run typecheck`, `npm run build` | pass |
| `npm test` (embedded Postgres) | 59 of 59 |
| `npm test` (PostgreSQL 16) | 59 of 59 |
| `npx playwright test` (Chromium) | 5 of 5 |
| `npm run eval -- --rules` | 40 of 40, 0 constraint violations |
| `npm audit` | 0 vulnerabilities |
| Production start | refuses without a database; eval token 404; `/mcp` 401 without a token |

## Not verified, and limitations

- **Not deployed.** There is no live URL yet, so nothing has been tested on a deployed app.
- **No real LLM run.** Only the built-in parser has been tested.
- **Docker image not built** (no Docker daemon available).
- **Voice** was tested with a stand-in recognition engine, not a microphone.
- **External MCP clients:** the "wait for yes" rule is enforced by Genie. Another client only has to call `preview_order` and then `place_order` with the returned id; whether a human agreed is up to that client.
- Chat sessions, rate limits and live events are held in memory, so run one instance.

## Deployment readiness

Ready to deploy on Render with a Neon database; see the README. `EVAL_TOKEN_ENABLED` is `false` there. Set it to `true` only while automated graders need `POST /api/eval/token`.
