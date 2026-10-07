# AI Kalshi Paper Trader — Claude Handoff

## Goal

Build a self-hosted Mac Mini application that runs a 30-day autonomous **paper-trading experiment** against Kalshi public market data.

The initial bankroll is **fake $10**. No Kalshi account or authenticated trading should be required for paper mode.

The experiment asks:

> Can an LLM use current news to identify short-term Kalshi markets where its estimated probability materially differs from the market-implied probability?

This is an experiment/blog project, not a system that should automatically place real trades in the initial implementation.

---

## Core concept

Every day:

1. Ingest that day's relevant articles from the configured RSS feeds.
2. Summarize the articles with a dedicated LLM/model.
3. Retrieve eligible Kalshi markets.
4. Restrict markets to those closing within **24 hours**, excluding sports markets.
5. Have a prediction model estimate probabilities for candidate markets using the news summaries and market context.
6. Calculate market-vs-model discrepancy **deterministically in application code**.
7. Rank eligible contracts by discrepancy / expected value.
8. Select at most one paper position for the day.
9. Update the fake bankroll when markets resolve.
10. Record everything needed to reproduce and analyze the decision later.

The application should also publish an RSS feed of the paper trades eventually, so friends can see the hypothetical trades. The feed must clearly identify them as paper trades.

---

# Technology

## Backend

Use:

- **TypeScript**
- **Node.js**
- SQLite
- Simple HTTP server/API
- Scheduled jobs using a straightforward Node scheduler or cron/launchd
- No React

The user is comfortable with TypeScript/Node, Java, and Python, but wants TypeScript/Node for this project because it handles the API integrations and web application cleanly.

## Frontend

Use:

- Static HTML
- CSS
- Vanilla JavaScript

Do NOT introduce React, Vue, Angular, etc.

The dashboard should be simple, fast, and easy to self-host.

## Deployment

Run everything on the user's Mac Mini at home.

Keep the application usable from other devices on the home network.

The user has an existing home-network authentication pattern used by iPhone.Elliscode.com: an **8-digit login code**. Reuse the same general pattern rather than inventing a large authentication system.

Decision (2026-10-06): expose it on a public subdomain (e.g. `kalshi.elliscode.com`) through Caddy with Let's Encrypt, the same way as android.elliscode.com. Login codes are still only issued and accepted from the home network.

---

# Important architecture principle: model abstraction

Different parts of the system may use different models.

Do NOT hard-code the application around one model.

Create a provider/model abstraction such as:

```ts
interface NewsModel {
  summarize(article: Article): Promise<ArticleSummary>;
}

interface PredictionModel {
  estimateProbability(
    market: MarketContext,
    news: ArticleSummary[]
  ): Promise<Prediction>;
}
```

The implementation should allow different models/providers for:

- News summarization
- Market probability estimation
- Optional later analysis

For example:

```text
RSS article
    ↓
NewsModel
    ↓
3-line summary

Market + summaries
    ↓
PredictionModel
    ↓
AI probability + reasoning
```

The specific model names/providers should be configuration, not business logic.

Decision (2026-10-06): to keep inference costs down, the first version uses OpenAI's **luna** model for both news summarization and probability estimation.

The project should be easy to extend from one model to multiple models.

Decision (2026-10-06): OpenAI's Decisions API is available as a second prediction provider (`"provider": "openai-decisions"`; see docs/2026-10-06-decisions-plan.md).
- It returns calibrated probabilities but no reasoning, so the chosen trade gets an explanation written after the decision, labelled as such.
- Both providers will be compared on the same news before the paper run starts, and one will be used for the whole run.

---

# Kalshi

Use Kalshi's **public market-data API** for paper mode.

Do not require authenticated Kalshi credentials for the initial implementation.

The application needs to retrieve enough information to determine:

- market/question
- market status
- current YES/NO prices
- liquidity/order-book information if available
- close/resolution time
- settlement/result once resolved
- identifiers needed to track the market over time

Do not assume a particular Kalshi endpoint forever. Isolate the Kalshi API client behind a service:

```ts
interface KalshiClient {
  getEligibleMarkets(): Promise<Market[]>;
  getMarketSnapshot(marketId: string): Promise<MarketSnapshot>;
  getMarketResult(marketId: string): Promise<MarketResult>;
}
```

If API details change, only this layer should need significant modification.

---

# News ingestion

Ingest from **any arbitrary RSS (or Atom) feed**, not just NPR. NPR is only an example starting source.

The list of feeds should be configuration, not code. Adding or removing a source should mean adding or removing a feed URL, with no code changes. Store feeds in the database (for example a `news_sources` / `feeds` table) or a config file, with at least:

- feed URL
- display name / source label
- enabled flag
- optional category/tag
- date added

Isolate feed fetching and parsing behind a service so feed-specific quirks stay out of the rest of the pipeline:

```ts
interface FeedIngestor {
  fetchArticles(feed: FeedConfig, since: Date): Promise<Article[]>;
}
```

The ingestor should:

- handle RSS 2.0 and Atom
- tolerate missing or malformed fields (missing dates, missing descriptions, odd encodings)
- deduplicate articles across feeds (the same story can appear in several feeds), using canonical URL and/or GUID
- keep going if one feed fails, logging the failure, instead of failing the whole run

For each article ingested, store:

- URL
- title
- published timestamp
- source (which feed it came from)
- ingestion timestamp
- raw metadata available from the feed
- summary
- model/provider used for summary
- model version if available
- prompt/version identifier

Do not overwrite historical summaries.

A summary generated on October 6 should remain exactly what the system used on October 6 even if the model changes later.

The initial target is a **three-line summary** per article.

---

# Market eligibility

The experiment should focus on short-term markets.

Initial eligibility:

- Closes within **24 hours**
- Is not a sports market (event/series category `Sports` is excluded)
- Every eligible non-sports market gets a probability estimate (no top-N cutoff)
- Market is open/tradable
- Has usable current pricing
- Has enough liquidity to make the displayed price meaningful
- Has a question that the model can reasonably analyze
- Has relevant news/context when possible

Do not force a trade every day.

The system must be allowed to return:

```text
NO TRADE
```

when no market has sufficient edge.

This is important. Do not manufacture a bet just to keep the experiment running.

---

# Probability / edge model

The LLM should NOT decide the final bet size or bankroll math.

The LLM's job is primarily:

> Given the market question, current market probability, and relevant news, estimate the probability of the outcome and explain why.

Example:

```json
{
  "market_probability": 0.30,
  "model_probability": 0.55,
  "confidence": 0.72,
  "reasoning": "...",
  "relevant_articles": ["article-id-1", "article-id-4"]
}
```

The application then calculates:

```text
probability discrepancy =
    model_probability - market_probability
```

and evaluates expected value / profitability deterministically.

The application must account for applicable Kalshi fees when calculating expected value for real-world economics.

Do not allow the LLM to invent the fee calculation.

---

# What the strategy is looking for

The strategy should NOT simply look for markets near 50/50.

It should look for **mispricing**.

Example:

```text
Market probability: 30%
AI probability:     55%
Difference:         +25 percentage points
```

is more interesting than:

```text
Market probability: 49%
AI probability:     52%
Difference:          +3 percentage points
```

A low-probability contract is NOT automatically desirable.

The key question is:

> Does the model believe the event is substantially more likely than the market price implies?

Likewise, the model should be able to identify situations where YES is overpriced and the better position is NO.

---

# Candidate ranking

Rank eligible markets based on deterministic metrics.

At minimum calculate:

- market probability
- model probability
- absolute probability discrepancy
- directional edge
- estimated expected value after fees
- current contract price
- estimated payout
- resolution time
- liquidity

Store all candidate calculations, not just the selected trade.

The dashboard should show the current candidates ranked by the strongest model/market disagreement.

---

# Paper bankroll

Initial bankroll:

```text
$10.00
```

The bankroll is fake.

Initial experiment duration:

```text
30 days
```

Decision (2026-10-06): the 30 days is how long the paper run will be watched before deciding whether to switch to live trading, not a limit built into the bot. The bot has no end date in either mode and keeps running until stopped by hand.

If bankroll reaches $0, the experiment stops.

Decision (2026-10-06): the stop is a bankroll **below $1** (the smallest bet), counted only once no open position is left that could still pay out.

Do not add money automatically.

Every bankroll change must be recorded as a transaction/history event.

---

# Dynamic bet sizing

Use the user's tiered sizing rule.

The concept is:

```text
$10–$19       → $1 bet
$20–$199      → $10 bet
$200–$1,999   → $100 bet
$2,000–$19,999 → $1,000 bet
...
```

The important property is:

> The bet size only increases by 10× after the bankroll has reached 2× the previous tier's starting bankroll.

Examples:

```text
Start: $10 → $1 bet

Reach $20 → $10 bet

Reach $200 → $100 bet

Reach $2,000 → $1,000 bet
```

If the bankroll falls below a tier threshold, the bet size should decrease accordingly.

Implement this as deterministic code.

Do not let the LLM choose the amount.

---

# One position at a time

Initial strategy:

- At most **one new paper position at a time**
- Do not open another position while the previous position is unresolved
- Position should resolve within the 24-hour eligibility window
- Once resolved, update bankroll and become eligible for the next trade

This keeps the experiment easy to understand and prevents the bankroll from being accidentally overcommitted.

Decision (2026-10-06): replaced with **at most one new paper position per day**. Earlier positions may still be open while a new one is taken (some markets close within 24 hours but settle days later), but never two positions in the same market. Bet size is based on the cash balance, so money tied up in open positions is not bet again.

---

# Paper trade record

Every selected trade must capture the exact information available when the decision was made.

Example:

```text
trade_id
market_id
market_question
timestamp
resolution_timestamp
direction
contract_price
market_probability
model_probability
probability_edge
model_confidence
bet_amount
contracts
estimated_gross_payout
estimated_fees
estimated_net_profit
reasoning
news_article_ids
model_provider
model_name
prompt_version
status
result
actual_pnl
```

Never overwrite the original decision.

After resolution, append/update only the resolution fields.

This is critical for later analysis.

---

# Historical snapshots

Do NOT only store the latest market price.

Store market snapshots over time.

Example:

```text
market_id
timestamp
yes_price
no_price
volume
open_interest
resolution_time
```

This allows the eventual blog post to answer:

> What did the market look like when the AI made its prediction?

rather than reconstructing it later from current data.

---

# Database

Start with SQLite.

Suggested tables:

```text
feeds
articles
article_summaries
markets
market_snapshots
predictions
paper_trades
bankroll_transactions
bankroll_snapshots
model_runs
```

Potentially:

```text
strategy_runs
```

if useful for grouping daily execution.

Use migrations.

Keep schema simple and normalized enough to support analysis.

---

# Dashboard

Build a static HTML/CSS/JS dashboard backed by a small Node API.

The dashboard is primarily a monitoring/debugging interface.

## Main sections

### 1. Bankroll

Show:

- current bankroll
- starting bankroll
- total P/L
- current bet tier
- next tier threshold
- current position

Main chart:

> **Fake bankroll over time**

X axis = day/time  
Y axis = dollars

If bankroll falls below $1, the experiment stops and the chart ends there.

Also show trade markers if practical.

---

### 2. Today's news

List every article ingested today.

For each:

```text
Title
Published time
Source
3-line Luna/model summary
Model/provider
```

Include processing status:

```text
✓ ingested
✓ summarized
```

The user wants to be able to see exactly what news the system fed into the prediction process.

---

### 3. Eligible markets

Rank current eligible contracts.

Columns:

```text
Rank
Market
Resolves
Market %
AI %
Difference
Expected value
Price
Direction
```

Example:

```text
1   Market A   31% → 54%   +23 pts
2   Market B   62% → 71%    +9 pts
3   Market C   44% → 51%    +7 pts
```

Clicking a market should show:

- full question
- current pricing
- model prediction
- reasoning
- relevant articles
- resolution time
- historical snapshots if available

---

### 4. Current paper position

If there is a position:

```text
Market
Direction
Entry price
Contracts
Bet amount
Model probability
Market probability
Expected edge
Resolution time
Current status
```

If there is no position:

```text
NO POSITION
```

---

### 5. Historical trades

Show every trade:

```text
Date
Market
Direction
Entry
AI probability
Market probability
Edge
Bet
Result
P/L
```

---

# Analytics to preserve for the eventual blog post

The system should make these easy to calculate later:

- Total trades
- No-trade days
- Wins
- Losses
- Win rate
- Total P/L
- ROI
- Average probability edge
- Average realized P/L
- P/L by market probability bucket
- AI probability vs actual outcome
- Market probability vs actual outcome
- AI calibration
- Performance by model/provider
- Performance by news category/source
- Performance by resolution horizon

The most important comparison is:

```text
Market implied probability
vs.
AI estimated probability
vs.
Actual outcome
```

A 55% win rate by itself is not sufficient to establish that the strategy has an edge.

---

# Calibration analysis

Eventually create a calibration chart/table.

For example:

```text
AI predicted 10–20% → actual win rate
AI predicted 20–30% → actual win rate
...
AI predicted 80–90% → actual win rate
```

Also compare AI calibration against the market.

This is more informative than simply looking at win rate.

---

# RSS trade feed

Eventually expose a public/private RSS feed containing paper trades.

Each trade item should include:

- timestamp
- market
- direction
- entry price
- hypothetical bet size
- market probability
- AI probability
- probability discrepancy
- brief reasoning

Clearly label every item:

```text
PAPER TRADE — NOT A REAL KALSHI ORDER
```

When the market resolves, retain the original trade publication and record the result separately.

Do not rewrite history.

---

# Authentication

Reuse the existing iPhone.Elliscode.com-style local authentication pattern:

- Home-network access
- 8-digit login code
- Minimal session/auth implementation
- No need for a public user registration system

The dashboard is primarily for the owner.

Do not build unnecessary account-management functionality.

---

# Scheduling

The system should have a daily pipeline roughly like:

```text
Daily job
   ↓
Fetch articles from all enabled RSS feeds
   ↓
Deduplicate (within and across feeds)
   ↓
Summarize articles
   ↓
Fetch Kalshi markets
   ↓
Filter eligible markets
   ↓
Collect current market snapshots
   ↓
Run prediction model on candidates
   ↓
Calculate edge/EV in code
   ↓
Rank candidates
   ↓
If sufficient edge and no open position:
    create paper trade
else:
    record NO TRADE
```

A separate resolution job should periodically check open positions and settle them.

Do not rely on the daily job to resolve positions.

---

# Logging / observability

Log enough information to debug every run.

Each daily run should have a run ID.

Example:

```text
RUN 2026-10-06-001

News:
  47 articles ingested
  43 summarized
  4 skipped/failed

Markets:
  312 markets retrieved
  38 eligible
  38 analyzed

Decision:
  Market: ...
  Direction: YES
  Market probability: 31%
  Model probability: 54%
  Edge: +23 pts
  Bet: $1
```

Errors should not silently cause a fake trade.

If the LLM fails, Kalshi data is stale, or required information is missing:

```text
NO TRADE — DATA/ANALYSIS FAILURE
```

rather than guessing.

---

# Model prompts

Keep prompts versioned.

Example:

```text
NEWS_SUMMARY_PROMPT_V1
MARKET_PREDICTION_PROMPT_V1
```

Store the prompt version with every model result.

This lets the experiment distinguish:

> strategy performance changed

from:

> prompt/model changed.

---

# Important safety/experiment rules

The first implementation is PAPER ONLY.

Do not implement real-money trading unless explicitly requested later.

Do not store or request Kalshi private trading credentials in the initial version.

The system should never automatically deposit money.

The system should never autonomously increase the monthly bankroll.

The deterministic application code controls:

- eligibility
- fees
- EV calculations
- bet sizing
- bankroll
- position limits
- resolution
- experiment shutdown

The LLM controls only its analysis/prediction output.

---

# Future real-money mode

Do not implement initially.

If eventually added, it should be a completely explicit separate mode:

```text
PAPER
LIVE
```

with live trading disabled by default.

The paper prediction pipeline should remain identical between modes.

Only the execution layer should differ:

```text
PaperExecutionService
LiveExecutionService
```

The user intends any eventual real-money experiment to begin with only **$10**, with no automatic additional funding.

Decision (2026-10-06): LIVE mode is implemented (see docs/2026-10-06-live-trading-plan.md and the README's "Live mode" section).
- PAPER stays the default.
- LIVE needs `"mode": "LIVE"`, `KALSHI_LIVE_TRADING=enabled`, a Kalshi key, and its own database. Production also needs `KALSHI_PRODUCTION=yes-real-money`.
- Bets use the same tier rule, sized from the experiment ledger rather than the Kalshi account.
- Rollout goes through Kalshi's demo exchange first.

---

# Suggested project structure

```text
ai-kalshi/
├── src/
│   ├── api/
│   ├── jobs/
│   ├── kalshi/
│   ├── news/
│   ├── models/
│   │   ├── NewsModel.ts
│   │   ├── PredictionModel.ts
│   │   └── providers/
│   ├── strategy/
│   ├── paper/
│   ├── database/
│   ├── auth/
│   ├── rss/
│   └── config/
├── public/
│   ├── index.html
│   ├── css/
│   └── js/
├── migrations/
├── prompts/
├── tests/
├── package.json
├── tsconfig.json
└── README.md
```

Keep frontend and backend loosely coupled through JSON API endpoints.

---

# Development priorities

Build in this order:

1. Project skeleton + SQLite
2. Kalshi public market-data client
3. Generic RSS feed ingestion (configurable feed list)
4. Model abstraction
5. News summarization
6. Market prediction
7. Deterministic probability/EV calculations
8. Paper bankroll + tiered bet sizing
9. Trade/resolution engine
10. Dashboard
11. 8-digit local authentication
12. RSS feed
13. Historical analytics/calibration
14. Automated scheduling
15. Tests and operational hardening

Do not start by building a complicated frontend.

Get the daily pipeline working from the command line first.

---

# Definition of done for V1

A successful V1 should be able to run locally and produce:

```text
Today's articles from configured RSS feeds
        ↓
3-line summaries
        ↓
Eligible <24h non-sports Kalshi markets
        ↓
Model probabilities
        ↓
Ranked market discrepancies
        ↓
One paper trade OR NO TRADE
        ↓
Fake bankroll update
        ↓
Dashboard
        ↓
Persistent historical record
```

It should be possible to shut the application down and restart it without losing the experiment state.

The 30-day experiment should be reproducible from the stored database.

The ultimate goal is not merely to make fake money.

The goal is to produce a clean dataset answering:

> **Does an LLM consistently identify probability discrepancies in short-duration prediction markets using current news?**


### Fees

**Do not model Kalshi fees as a flat 2% fee.** The ~2% figure is only a useful approximation around 50/50 contracts.

For the current general trading fee schedule, use the price-dependent formula:

`fee = ceil_to_cent(0.07 × contracts × P × (1 − P))`

where:
- `contracts` = number of contracts purchased
- `P` = contract price as a decimal probability (for example, 0.50)
- `ceil_to_cent` = round the resulting fee up to the next cent

Examples:
- 2 contracts at $0.50: raw fee = $0.035 → **$0.04**
- 6 contracts at $0.50 ($3.00 position): raw fee = $0.105 → **$0.11**
- 4 contracts at $0.75 ($3.00 position): raw fee = $0.0525 → **$0.06**

The exact fee schedule should be verified against Kalshi's current official documentation when implementing the API integration, because fees can change.

Implement fees behind a dedicated function/module so the fee schedule can be updated without changing strategy code.

**Important:** EV, trade eligibility, and paper P/L must all use the same fee calculation. Never calculate an apparent edge using pre-fee prices and then ignore the fee when deciding whether to trade.


### Fee-aware strategy rule

The strategy must compare the AI's estimated probability against the market-implied probability **after accounting for transaction fees**. A small probability discrepancy is not automatically a trade: the expected value must remain positive after fees.
