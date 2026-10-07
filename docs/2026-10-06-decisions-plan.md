# Plan: OpenAI Decisions API as a second prediction provider

## Context

OpenAI released a Decisions API (`POST /v1/decisions`, public beta). It returns calibrated probabilities for typed questions, is about 10× faster than the Responses API, and supports only `gpt-6-luna`. The bot's probability step is a classification-style task, so it's a natural fit.

The goal:
- Summaries stay on `gpt-6-luna` through the Responses API, unchanged.
- Probabilities can come from Decisions instead, chosen in `config.json`.
- Both providers stay available, so they can be compared on the same news and markets before the paper run starts.

### What the API offers

From the guide and the installed SDK (`openai` 7.30.0, `client.decisions.create`):
- **Request:** `{ model, input, questions }`.
  - `input` is a string, or user messages with `input_text` (and images). There are no system or developer messages and no separate instructions field.
  - Question types:
    - `predicate {instructions, name}` → `probability` (0–1);
    - `choice {instructions, name, choices}` → `choice`, `probabilities`, `confidence`;
    - `score {instructions, name, levels}` → `score` (weighted average level), `probabilities`, `confidence`.
  - Several independent questions per request. Answers come back in question order, and any answer may be a `refusal`.
- **Usage:** `input_tokens`, with `cached_tokens` and `cache_write_tokens`, plus `output_tokens`.
- **Pricing:** $0.10 per million input tokens, with no output or cache charges.
- **Not available:** written reasoning, cited sources, prompt-cache options and prewarming.

## Design

### Provider: `src/models/providers/openaiDecisions.ts`

`OpenAiDecisionsModel` implements the existing `PredictionModel` interface, so `dailyRun.ts` calls it exactly like today: one call per Kalshi event.

- **Input:** three user messages:
  1. forecasting guidance (from the prompt file);
  2. the existing news block (`newsMessage`, src/models/prompts.ts);
  3. the existing event block (`eventMessage`).

  It's the same evidence the Responses provider sees, including the market-implied price.
- **Questions:** two per market, named by position (`p0`, `c0`, `p1`, `c1`, …) and mapped back to tickers, since tickers contain characters that may not be valid names:
  - `predicate` **p**: the probability that market *ticker* ("*title* | YES means …") resolves YES under its rules. Becomes `model_probability`.
  - `score` **c**: how much specific evidence the news gives about this market beyond its current price. Levels: `none`, `weak`, `moderate`, `strong`. Confidence = the score ÷ 3 (0–1), so the existing `minConfidence` threshold keeps the same meaning.
- **Large events:** split into several calls if an event has more markets than `decisions.maxMarketsPerCall` (config, default 20). There's no documented limit; this guards against an undocumented one.
- **Refusals:** a refused or missing answer for a market leaves it unpredicted, recorded as "model refused." That's the same as a market missing from a Responses answer today.
- **Recording:**
  - **`predictions`:** `provider = 'openai-decisions'`, prompt version `MARKET_PREDICTION_DECISIONS_V1`, `reasoning = '(Decisions API: no written reasoning)'` and `relevant_article_ids = []`.
  - **`model_runs`:** the request, response and tokens, including cached tokens, are stored as for any call.
- **Prompt file:** `prompts/market_prediction_decisions_v1.md` holds the guidance and the two question templates, versioned like the others.

### Explanation for the chosen trade: `TradeExplainer`

The proposal requires reasoning on every trade (dashboard, trade feed, analytics by news source). Decisions doesn't write any, so:

- **New interface `TradeExplainer.explainTrade(market, prediction, news)`** returns `{ explanation, relevantArticleIds }`. It's implemented on `OpenAiModel` with the Responses API and a new prompt, `prompts/trade_explanation_v1.md`.
- **When it runs:** in `dailyRun.ts`, after the order-book check confirms the trade and **before** `executor.open`, so the explanation is part of the immutable trade record. It's only called when the prediction has no reasoning of its own, so the Responses provider path is unchanged.
- **It's written after the decision.** The explanation is the model justifying a probability that Decisions produced, not the reasoning that produced it. It's stored and labelled that way:
  - the trade's `reasoning` starts with `Explanation (written after the decision):`;
  - the dashboard and trade feed show that label.
- **If the explanation call fails, the trade still goes ahead,** with `reasoning = '(explanation unavailable)'`. The explanation describes the decision; it isn't part of making it. The failure is logged.
- **Config:** `models.explanation: { provider: 'openai', model: 'gpt-6-luna' }`.

### Config and costs

```json
"models": {
  "summary":     { "provider": "openai",           "model": "gpt-6-luna" },
  "prediction":  { "provider": "openai-decisions", "model": "gpt-6-luna" },
  "explanation": { "provider": "openai",           "model": "gpt-6-luna" },
  "pricing": {
    "gpt-6-luna": { "inputPerMTok": 0.10, "cachedInputPerMTok": 0.01, "outputPerMTok": 0.50 },
    "openai-decisions/gpt-6-luna": { "inputPerMTok": 0.10, "cachedInputPerMTok": 0.10, "outputPerMTok": 0 }
  }
}
```

- **The default stays `"provider": "openai"`.** Nothing changes until you switch.
- **Cost estimates:** `estimateCostUsd` (src/models/record.ts) looks up `provider/model` first, then `model`, so Decisions calls are priced separately.

  The cached-input rate for Decisions is set to the full $0.10 until real bills show whether cached tokens are discounted; that keeps the estimate on the safe side. Every run's cost line shows the actual token counts, so the figure can be corrected.
- **Expected cost:** about 1.2M input tokens per run, roughly $0.12 per run before any caching discount. The current path costs about $0.03, so the difference is pennies a day either way.

### Comparing providers

- **New `run --prediction-provider <name>` flag:** overrides `models.prediction.provider` for one run.
- **Side-by-side dry runs:** run on a scratch database on the same day, a few minutes apart, to get the same news and nearly the same prices:

  ```sh
  node src/cli.ts run --dry-run --db data/compare.db --prediction-provider openai
  node src/cli.ts run --dry-run --db data/compare.db --prediction-provider openai-decisions
  ```

- **Calibration:** once those markets settle, `node src/cli.ts resolve --db data/compare.db` records the outcomes. The analytics tab's calibration table ("By model") then shows each provider's Brier score against the market's.
- **Quick summary:** a new `compare` command prints, per provider, for the latest runs in a database:
  - markets analyzed;
  - the share that copied the market price;
  - the average absolute edge;
  - how many passed the trade thresholds;
  - cost.

## Files

| File | Change |
|---|---|
| `src/models/providers/openaiDecisions.ts` | new provider |
| `src/models/TradeExplainer.ts` | new interface |
| `src/models/providers/openai.ts` | implements `explainTrade` |
| `prompts/market_prediction_decisions_v1.md`, `prompts/trade_explanation_v1.md` | new prompts |
| `src/models/prompts.ts` | new prompt versions and the shared input builders |
| `src/models/factory.ts` | `openai-decisions` provider and the explainer |
| `src/config/config.ts` | `models.explanation`, `decisions.maxMarketsPerCall` |
| `src/models/record.ts` | `provider/model` pricing lookup |
| `src/jobs/dailyRun.ts` | explanation step before `executor.open` |
| `src/cli.ts` | `--prediction-provider`, `compare` |
| `public/js/app.js`, `src/rss/tradeFeed.ts` | show the "written after the decision" label |
| README, `docs/PROPOSAL.md` | provider docs and a dated decision note |

## Verification

- **Unit tests (stubbed OpenAI client, no network):**
  - the request has two questions per market, user-only messages and the right names;
  - answers map back to tickers;
  - score → confidence (`none` = 0 … `strong` = 1);
  - a refusal leaves only that market unpredicted;
  - large events are split into chunks;
  - pricing is looked up by `provider/model`.
- **Pipeline tests:**
  - with a reasoning-less fake provider, the trade carries the explanation and its label;
  - an explanation failure still trades, with the placeholder;
  - with the Responses provider, no explanation call is made and behaviour is unchanged.
- **Existing tests:** all 75 still pass.
- **Real check (your key):**
  - one `run --dry-run --prediction-provider openai-decisions`: the run log shows the probabilities, token counts and cost;
  - then the side-by-side comparison above, over a few days, before deciding which provider the paper run uses.
