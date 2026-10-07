# kalshi-bot: AI Kalshi paper trader

A **paper-trading** experiment with no fixed end date. Each day it:

1. Pulls articles from any configured RSS/Atom feeds.
2. Has an LLM write a 3-line summary of each article.
3. Fetches every non-sports Kalshi market closing within 24 hours.
4. Asks an LLM to estimate each eligible market's probability.
5. Computes edge and expected value **after Kalshi fees** in deterministic code.
6. Makes at most one fake trade from a $10 bankroll.

Everything is recorded so the experiment can be analyzed and reproduced later.

**Paper by default.** In PAPER mode (the default) no Kalshi account or credentials are used: trades are simulated from real market prices. LIVE mode places real Kalshi orders and is off unless several deliberate switches are set; see [Live mode](#live-mode). See [docs/PROPOSAL.md](docs/PROPOSAL.md) for the brief, and [docs/2026-10-06-plan.md](docs/2026-10-06-plan.md) and [docs/2026-10-06-live-trading-plan.md](docs/2026-10-06-live-trading-plan.md) for the implementation plans.

## Setup

```sh
nvm use                      # Node 24 (.nvmrc)
npm ci
cp .env.example .env         # set OPENAI_API_KEY
cp config.example.json config.json   # optional: override any default in src/config/config.ts
node src/cli.ts migrate
```

Both model roles default to OpenAI's `gpt-6-luna` model. They are set in `config.json` under `models.summary` and `models.prediction`. To get cost estimates in run logs, add prices in USD per million tokens under `models.pricing`:

```json
"pricing": { "gpt-6-luna": { "inputPerMTok": 0.10, "cachedInputPerMTok": 0.01, "outputPerMTok": 0.50 } }
```

Without a pricing entry, the run log reports the cost as unknown rather than guessing it.

### Prediction providers

`models.prediction.provider` picks how probabilities are made. Summaries always use the Responses API.

| Provider | API | Per market | Reasoning |
|---|---|---|---|
| `openai` (default) | Responses, structured JSON | probability, confidence, reasoning, cited articles | written by the model as it predicts |
| `openai-decisions` | [Decisions](https://developers.openai.com/api/docs/guides/decisions) (beta, `gpt-6-luna` only) | a calibrated probability, plus an evidence score (none / weak / moderate / strong) that becomes the confidence | none. The chosen trade gets an explanation from `models.explanation`, stored as "Explanation (written after the decision): …" |

**To compare them** on the same day's news, use a scratch database, then compare. After the markets settle, `resolve` adds each provider's calibration (Brier score):

```sh
node src/cli.ts run --dry-run --db data/compare.db --prediction-provider openai
node src/cli.ts run --dry-run --db data/compare.db --prediction-provider openai-decisions
node src/cli.ts compare --db data/compare.db
node src/cli.ts resolve --db data/compare.db    # later, once those markets have closed
```

## Command line

```sh
node src/cli.ts status                       # bankroll, tier, position, last run
node src/cli.ts feeds list
node src/cli.ts feeds add <url> --name "Reuters Business" --category business
node src/cli.ts feeds disable <id|url>
node src/cli.ts run --dry-run                # full pipeline, but records no trade
node src/cli.ts run --dry-run --fake-models --db /tmp/scratch.db   # no OpenAI calls at all
node src/cli.ts run                          # the real daily run
node src/cli.ts resolve                      # settle the open position, record market results
node src/cli.ts serve                        # dashboard + scheduler
node src/cli.ts auth revoke-all              # log out every dashboard session
```

A new database starts with 20 feeds: 3 NPR feeds plus 17 matched to the kinds of markets that close within 24 hours (markets, economy, energy, crypto, entertainment, tech, politics). They're in `migrations/002_seed_feeds.sql` and `migrations/003_market_feeds.sql`. Any RSS 2.0 or Atom feed works.

## How a run decides

All of the following is deterministic code in `src/strategy/`. The LLM only supplies probabilities, confidence and reasoning.

- **Eligibility:**
  - status active, binary, closes 1–24h from now
  - two-sided quote, spread ≤ $0.10, YES ask between $0.20 and $0.80 (keeps long shots out)
  - some 24h volume
  - a known fee schedule
  - every rejection is stored with its reason
- **Prediction:** one model call per Kalshi event, so strike ladders get consistent probabilities. Every call starts with the same block of article summaries, so OpenAI's prompt caching bills that shared part at the cached rate.
- **EV:** buy YES at the ask or NO at the NO ask.
  - Contracts = the most that fit the tier bet, including the fee.
  - Fee = `ceil_to_cent(0.07 × series fee_multiplier × Σ C·P·(1−P))`.
  - EV = P(win) × payout − cost − fee.
- **Rank:** by expected value in dollars after fees, then by absolute edge.
- **Trade** when all of these hold (thresholds are in config):
  - EV per dollar ≥ 5%
  - edge ≥ 5 points
  - confidence ≥ 0.5
  - no trade has been opened yet today, and there is no open position in that market (several positions can be open at once)

  Before the trade, the order book is re-fetched and walked so the fill price is real. If the edge is gone, the run tries the next candidate (up to 3).
- **Bet size:** $1 below $20; above that, the largest power of ten ≤ bankroll / 2.
- **Failures:** any data or model failure produces `NO TRADE — DATA/ANALYSIS FAILURE`, never a guessed trade.

The resolve job runs every 15 minutes. It settles the trade and records the outcome of **every** predicted market, which is what the calibration analysis uses.

## Data integrity

- Money is stored as integer ticks ($1 = 10000), so sub-penny prices are exact.
- SQLite triggers make article summaries, predictions and ledger entries append-only.
- Paper trades' decision fields are immutable: only the resolution fields can change.
- Each daily run stores its log, counts, every candidate and every model call (request, response, tokens, prompt version) under a run ID like `2026-10-06-001`.

## Dashboard and deployment

- `serve` listens on `127.0.0.1:8090`. Caddy serves the paper instance at `https://paper.kalshi.elliscode.com`; a live instance runs separately at `https://kalshi.elliscode.com` on port 8091 (see `Caddyfile` and [docs/INITIAL_SETUP.md](docs/INITIAL_SETUP.md#paper-and-live-side-by-side)).
- **Login:** the same pattern as android.elliscode.com. Each login page load from the home network prints an 8-digit code in the server log. Codes are only issued and accepted from home, with 2 attempts per hour. A session lasts 4 months and works from anywhere.
- **`/feed.xml`:** the paper-trade RSS feed for friends. Every item is labelled `PAPER TRADE — NOT A REAL KALSHI ORDER`. Set `TRADE_FEED_KEY` in `.env` to require `?key=`.

**One-time setup (you):**
- DNS records for `paper.kalshi.elliscode.com` (and `kalshi.elliscode.com` for live) pointing at the home IP.
- TCP 443 forwarded to this Mac.
- Caddy: if android-on-kaios's Caddy already runs on this Mac, add the blocks from this repo's `Caddyfile` to that Caddyfile and reload it.

**Autostart:** `./scripts/install-autostart.sh` installs a launchd agent that runs the server using the nvm Node from `.nvmrc`. Add `--with-caddy` to also run this repo's Caddyfile. Logs, including login codes, go to `logs/server.log`.

## Live mode

PAPER and LIVE share everything up to the trade decision: news, predictions, ranking and the tier bet size. Only execution differs.

**Turning it on takes all of these.** If any is missing, the app refuses to start; it never falls back to paper quietly.

| Where | Setting |
|---|---|
| `config.json` | `"mode": "LIVE"` |
| `.env` | `KALSHI_LIVE_TRADING=enabled` |
| `.env` | `KALSHI_API_KEY_ID` and `KALSHI_PRIVATE_KEY_PATH` (an Ed25519 or RSA key file outside the repo, `chmod 600`) |
| `config.json` | a `dbPath` for a fresh database. PAPER and LIVE never share one, and neither do demo and production |
| `config.json` + `.env` | for real money: `"kalshi": { "environment": "production" }` **and** `KALSHI_PRODUCTION=yes-real-money`. The default environment is Kalshi's demo exchange (fake money) |

**How a live trade works:**
- **Sizing:** the bet is the same tier rule as paper, sized from the experiment's own ledger (the starting $10 plus or minus results), never the whole Kalshi account. It is re-checked independently just before the order.
- **The order:** an immediate-or-cancel limit order at the worst price the EV calculation accepted. Kalshi's V2 orders use a single YES book, so YES is a `bid` and NO is an `ask` at 1 − the NO price. Whatever doesn't fill immediately is cancelled.
- **What's recorded:** the actual fill (contracts, prices and Kalshi's fees). The modelled price and fee are kept alongside for comparison. Settlement uses Kalshi's real payout.
- **Retries:** order requests are never retried. If an order's outcome is unknown (timeout, network error), the bot looks it up through fills; if it still can't tell, it pauses trading.
- **Reconciliation:** after every resolve, the bot checks the Kalshi account against the books: cash must cover the ledger, and positions must match. Any mismatch pauses trading. Extra cash in the account is fine.

**Kill switch:** `node src/cli.ts live pause [reason]` / `live resume`. While paused, the bot still predicts and settles but opens nothing new. The dashboard shows a red banner.

**Commands:**

```sh
node src/cli.ts live check        # validates the key and prints balance and positions; never trades
node src/cli.ts live status       # kill switch and last reconciliation
node src/cli.ts live reconcile
node src/cli.ts live order-test --ticker T --side no --count 1 --price 0.40   # demo only, by hand
```

Rollout: demo first, including a manual YES and NO `order-test`, then a few days of LIVE on demo, then production. See [docs/INITIAL_SETUP.md](docs/INITIAL_SETUP.md#switching-to-live).

## Tests

```sh
npm test          # node:test, offline: fake models, fake Kalshi, fixture feeds
npm run typecheck
```
