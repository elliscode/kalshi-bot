# kalshi-bot: AI Kalshi paper trader

A 30-day **paper-trading** experiment. Each day it:

1. Pulls articles from any configured RSS/Atom feeds.
2. Has an LLM write a 3-line summary of each article.
3. Fetches every non-sports Kalshi market closing within 24 hours.
4. Asks an LLM to estimate each eligible market's probability.
5. Computes edge and expected value **after Kalshi fees** in deterministic code.
6. Makes at most one fake trade from a $10 bankroll.

Everything is recorded so the experiment can be analyzed and reproduced later.

**Paper only.** No Kalshi account or credentials are used, and there is no live trading code. See [docs/PROPOSAL.md](docs/PROPOSAL.md) for the brief and [docs/2026-10-06-plan.md](docs/2026-10-06-plan.md) for the implementation plan.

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

- `serve` listens on `127.0.0.1:8090`. Caddy serves it at `https://kalshi.elliscode.com` (see `Caddyfile`).
- **Login:** the same pattern as android.elliscode.com. Each login page load from the home network prints an 8-digit code in the server log. Codes are only issued and accepted from home, with 2 attempts per hour. A session lasts 4 months and works from anywhere.
- **`/feed.xml`:** the paper-trade RSS feed for friends. Every item is labelled `PAPER TRADE — NOT A REAL KALSHI ORDER`. Set `TRADE_FEED_KEY` in `.env` to require `?key=`.

**One-time setup (you):**
- A DNS A record for `kalshi.elliscode.com` pointing at the home IP.
- TCP 443 forwarded to this Mac.
- Caddy: if android-on-kaios's Caddy already runs on this Mac, add the `kalshi.elliscode.com` block to that Caddyfile and reload it.

**Autostart:** `./scripts/install-autostart.sh` installs a launchd agent that runs the server using the nvm Node from `.nvmrc`. Add `--with-caddy` to also run this repo's Caddyfile. Logs, including login codes, go to `logs/server.log`.

## Tests

```sh
npm test          # node:test, offline: fake models, fake Kalshi, fixture feeds
npm run typecheck
```
