# Plan: live Kalshi trading behind a PAPER/LIVE mode flag

## Context

The bot is paper-only by design. Once the paper run has shown whether the model has an edge, the user wants to trade real money with a Kalshi API key, starting from the proposal's $10 with no automatic funding. The proposal (docs/PROPOSAL.md, "Future real-money mode") requires:
- an explicit PAPER/LIVE mode, disabled by default;
- an identical prediction pipeline in both modes, with only the execution layer differing.

Decisions made with the user:
- **Live is a fresh experiment** in its own database file, so paper and live results never mix.
- **The rollout goes through Kalshi's demo environment (fake money) before production.**

Facts from Kalshi's docs (docs.kalshi.com) that shape the design:
- **Auth:**
  - Headers: `KALSHI-ACCESS-KEY`, `KALSHI-ACCESS-TIMESTAMP` (ms) and `KALSHI-ACCESS-SIGNATURE` (base64).
  - Signed string: timestamp + METHOD + path, where the path includes `/trade-api/v2` and excludes the query string.
  - Keys are Ed25519 (PKCS#8, recommended) or RSA-2048 (RSA-PSS, SHA-256, MGF1-SHA256, salt = digest length). Node's built-in `crypto` supports both, so no new dependency.
- **Orders (V2):** `POST /portfolio/events/orders` with `{ ticker, side: "bid"|"ask", count: "3.00", price: "0.5600" (YES price, dollars), time_in_force: "immediate_or_cancel", self_trade_prevention_type, client_order_id }`.
  - The response includes `order_id`, `fill_count`, `remaining_count`, `average_fill_price` and `average_fee_paid`.
  - It's a single YES book: `bid` = buy YES, `ask` = NO exposure, and the NO price is 1 − YES price. Fills report `book_side` (bid=yes, ask=no) and `outcome_side`.
  - The legacy `/portfolio/orders` endpoint is deprecated no earlier than May 2026, so it isn't used.
- **Portfolio:**
  - `GET /portfolio/balance`: `balance` in cents.
  - `GET /portfolio/fills?order_id=`: `fee_cost`, `yes_price_dollars`, `no_price_dollars`, `count_fp`.
  - `GET /portfolio/positions`: `position_fp`, where negative means NO.
  - `GET /portfolio/settlements`: `market_result`, `revenue` in cents, `fee_cost`, `value` in cents per YES contract.
- **Demo:** `https://external-api.demo.kalshi.co/trade-api/v2`. It uses a separate account and separate keys, with mock funds.

## Design

### Mode flag and safety locks (src/config/config.ts)

New config:
```json
"mode": "PAPER",
"kalshi": { "environment": "demo" }
```

**Defaults:** `mode` PAPER and `environment` demo.

**Bet size in LIVE is unchanged:** the existing tier rule (`tierFor` in src/strategy/sizing.ts) sizes every bet: under $20 → $1, $20–199 → $10, $200–1,999 → $100, and so on. The bankroll it uses is the experiment's own ledger (the starting $10 plus or minus results), never the whole Kalshi account balance. There are no fixed dollar caps that would stop the tiers from growing.

**LIVE needs all four of these, or the app refuses to start.** It never falls back to paper silently.
1. `mode: "LIVE"` in config.json.
2. `KALSHI_LIVE_TRADING=enabled` in `.env`, a second deliberate switch.
3. `KALSHI_API_KEY_ID` and `KALSHI_PRIVATE_KEY_PATH` in `.env`. The key file lives outside the repo (e.g. `~/.config/kalshi-bot/`), must be chmod 600, and is checked at startup.
4. The database's experiment mode matches.

**Production needs one more switch:** `environment: "production"` also needs `KALSHI_PRODUCTION=yes-real-money` in `.env`, so moving from demo to production is a deliberate act.

**Separate databases per mode:** use `dbPath: "data/kalshi-live-demo.db"` or `"data/kalshi-live.db"`. A migration adds `experiment.mode` and `experiment.kalshi_environment`, set when the experiment is created. A mismatch with config, such as LIVE on a database that has paper trades, refuses to start.

### Authenticated client (src/kalshi/)

- **`KalshiAuth.ts`:** loads the PEM, detects Ed25519 vs RSA, and signs requests. Pure function, unit-tested by verifying signatures with the matching public key.
- **`KalshiTradingClient.ts`:** an interface plus an `AuthenticatedKalshiClient` covering:
  - `getBalance()`
  - `createOrder({ ticker, side, count, price, clientOrderId })`, always IOC
  - `getOrder(id)`
  - `getFills({ orderId | ticker, minTs })`
  - `getPositions()`
  - `getSettlements({ ticker | minTs })`

  It reuses `PublicKalshiClient`'s throttle and backoff, but **POST is never retried automatically** (see "Unknown outcomes" below).
- `PublicKalshiClient` keeps serving market data. Its base URL follows `kalshi.environment`, so demo uses demo markets.

### Execution (src/paper/ExecutionService.ts → `src/execution/`)

- **`ExecutionService.open` becomes async** (`Promise<number | null>`). Paper wraps its current synchronous body. `dailyRun.ts` awaits it, and `null` means nothing filled.
- **`TradeDecision` gains `limitPrice`:** the worst order-book level from `fillWithinBudget` (src/strategy/ev.ts). The order can never fill worse than the fill price the EV calculation assumed.
- **`LiveExecutionService.open(decision)`:**
  1. **Pre-trade checks:**
     - the kill switch is off;
     - an independent re-check of the tier rule: cost + modelled fee ≤ `tierFor(ledger bankroll).bet`. It's recomputed here, not passed in, as a backstop against a sizing bug;
     - Kalshi `balance` ≥ cost + modelled fee, so the real account can cover the order;
     - no existing Kalshi position in this ticker (checked with `getPositions`).
  2. **Order:** `client_order_id = <runId>-<ticker>`, deterministic, so a duplicate submit is recognizable.
     - YES → `side: "bid", price: limitPrice`.
     - NO → `side: "ask", price: 1 − limitPrice`. Because NO-side semantics on the single book are the riskiest assumption, the demo stage verifies them first (see Rollout).
  3. **Record the real fills:**
     - `fill_count = 0` → no trade. The attempt is logged in a new `live_orders` table and the run decision is `NO TRADE — ORDER NOT FILLED`.
     - Partial or full fill → fetch `getFills({ orderId })` and write the trade row with the actual contracts, average price and summed `fee_cost`.
     - Ledger stake and fee entries use the real amounts.
- **Schema (migration 004):**
  - A `live_orders` table holding every attempt: client_order_id, request, response, status and error.
  - New `paper_trades` columns, set at insert and covered by the immutability trigger:
    - `mode`, `kalshi_order_id`, `client_order_id`;
    - `estimated_contract_price` and `estimated_fees`, kept so the blog can compare modelled vs real fills and fees.

  The table keeps its name, documented as "trades (paper or live)".

### Settlement and reconciliation (src/jobs/)

- **`resolveJob` in LIVE** settles from `getSettlements` instead of the public market result. The payout is the real `revenue`, plus any settlement `fee_cost`. Public results are still recorded for calibration.
- **A new `reconcileJob`** runs after each resolve and every hour. It compares:
  - ledger cash against Kalshi `balance`, within 1¢ per open trade;
  - ledger open positions against `getPositions`.

  Any mismatch pauses trading (kill switch on), logs loudly, and shows a red banner on the dashboard. Resolve and reconcile keep running.

### Unknown outcomes and the kill switch

- **If an order POST times out or errors without a clear rejection,** the outcome is unknown. Don't retry. Instead:
  1. Look up `getFills({ ticker, minTs })` and orders by `client_order_id`.
  2. Record what actually happened.
  3. If it's still ambiguous, pause trading.
- **Kill switch:** a `settings` row (`trading_paused`, with a reason), managed by `node src/cli.ts live pause|resume|status`. A paused bot still predicts, logs and resolves, but places no orders.

### CLI and dashboard

- **`cli.ts live check`:** validates config and secrets, signs one request, and prints the environment, balance and positions. It never places orders. This is step 1 on each new machine and environment.
- **`cli.ts live order-test --ticker X --side yes|no --count 1 --price P`:** a demo-only, manual single-contract order to check order semantics. Refuses in production.
- **Dashboard:**
  - mode and environment badges: `PAPER`, `LIVE · DEMO`, or `LIVE · REAL MONEY` in red;
  - Kalshi balance next to the ledger balance;
  - the pause banner and its reason.
- **Trade feed:** live items say "LIVE TRADE (real money, $X)" instead of the paper label. The original-item-never-rewritten rule stays.

### Docs

- **README:** a "Live mode" section.
- **docs/INITIAL_SETUP.md:** a "Switching to live" section covering creating keys (demo, then production), storing the key file, and the locks.
- **PROPOSAL.md:** a dated decision note.
- **`.gitignore`:** add `*.pem`, `*.key` and `data/*.db`.

## Rollout

1. **Build and unit-test everything** with fake trading clients. PAPER behaviour must not change, and the existing 54 tests stay green.
2. **Demo, manual checks:**
   - `live check`;
   - one-contract `order-test` buying YES, then one buying NO. Confirm with `getPositions` that NO shows as a negative position, and with fills that `outcome_side` is "no";
   - let both settle and confirm `resolveJob` books the revenue correctly.
3. **Demo, automated:** run LIVE·DEMO for 3–5 days on its own database. Reconciliation must stay clean.
4. **Production:**
   1. Create the production key and fund the account with $10.
   2. Set `environment: "production"`, `KALSHI_PRODUCTION=yes-real-money` and a fresh `dbPath`.
   3. Run `live check`, then the first scheduled run.

## Verification

- **Unit tests:**
  - **Signing:** Ed25519 and RSA-PSS signatures verify with the public key, and the signed string excludes the query string.
  - **Startup locks:** each missing lock refuses to start; a mismatched database mode refuses; production without its switch refuses.
  - **`LiveExecutionService` with a fake client:**
    - full fill;
    - partial fill (books only what filled);
    - zero fill (no trade);
    - timeout leading to reconcile and pause;
    - the tier re-check rejects an oversized order, while a correctly tiered $10 or $100 bet goes through;
    - an account balance too low for the order is refused;
    - sizing uses the ledger bankroll, not a larger Kalshi account balance;
    - NO orders sent as `ask` at 1 − price.
  - **Live settlement** books real revenue and fees.
  - **Reconciliation:** a mismatch pauses trading.
- **Pipeline test in LIVE mode** with fake clients: one trade per day, the held-ticker rule, and the kill switch blocking orders while predictions continue.
- **Manual:** the demo steps in Rollout. The demo log must show a real Kalshi order id, actual fill price and fee, and a reconciliation pass.
