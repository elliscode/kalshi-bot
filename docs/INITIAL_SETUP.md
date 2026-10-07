# Initial setup

How to get the paper trader running on the Mac that will host it, reachable at `https://paper.kalshi.elliscode.com`.

The setup has four parts:

1. Install and configure the app.
2. Check that it works.
3. Set up DNS and Caddy.
4. Start it in a terminal window.

Everything runs under your user account. Nothing here needs `sudo`. The server runs only while its terminal window is open; nothing starts it automatically.

## 1. Mac settings

The scheduler only runs while the server's terminal window is open and the Mac is awake.

- **No sleep:** System Settings → Energy → turn on "Prevent automatic sleeping when the display is off". A sleeping Mac skips the daily run.
- **After a restart or power cut,** the server doesn't come back by itself. Log in and start it again (step 8).

## 2. Install

```sh
# Node 24 through nvm (skip the curl line if nvm is already installed)
curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.3/install.sh | bash
# open a new terminal so nvm is on your PATH, then:
nvm install 24

# The app
cd ~/git
git clone <this repo's URL> kalshi-bot
cd kalshi-bot
nvm use            # picks Node 24 from .nvmrc
npm ci
```

`npm ci` builds `better-sqlite3`, which `package.json` already approves. If that build fails with a compiler error, run `xcode-select --install`, then `npm rebuild better-sqlite3`.

## 3. Secrets and config

Neither `.env` nor `config.json` is in git.
- **`.env`** holds your OpenAI key. Copy it from the machine where you did the dry runs, using `scp` or AirDrop rather than email or chat, or create it fresh.
- **`config.json`** has no secrets. Create it from the example:

```sh
cp .env.example .env               # (if creating fresh) then set OPENAI_API_KEY=...
cp config.example.json config.json
```

`config.example.json` is the exact configuration used for the paper run, so the copy needs no edits:

```json
{
  "mode": "PAPER",
  "timezone": "America/New_York",
  "port": 8090,
  "publicHost": "paper.kalshi.elliscode.com",
  "models": {
    "summary": { "provider": "openai", "model": "gpt-6-luna", "buffer": 200 },
    "prediction": { "provider": "openai-decisions", "model": "gpt-6-luna", "buffer": 200 },
    "explanation": { "provider": "openai", "model": "gpt-6-luna", "buffer": 200 },
    "pricing": {
      "gpt-6-luna": {
        "inputPerMTok": 0.10,
        "cachedInputPerMTok": 0.01,
        "outputPerMTok": 0.50
      }
    }
  },
  "markets": { "horizonHours": 24, "minHoursToClose": 1, "excludedCategories": ["Sports"] },
  "eligibility": { "maxSpread": 0.10, "minYesAsk": 0.20, "maxYesAsk": 0.80, "minVolume24h": 1 },
  "strategy": { "minEvPerDollar": 0.05, "minEdgePts": 5, "minConfidence": 0.25 },
  "prediction": { "concurrency": 4, "maxCallsPerRun": 250 },
  "schedule": { "enabled": true, "dailyRun": "0 10 * * *", "resolve": "*/15 * * * *", "snapshot": "5 * * * *" },
  "kalshi": { "environment": "demo" }
}
```

| Setting | Meaning |
|---|---|
| `mode` | `PAPER` simulates trades. `LIVE` places real orders (see "Switching to live") |
| `port`, `publicHost` | where this instance listens, and its public hostname |
| `models.summary` | 3-line article summaries (Responses API) |
| `models.prediction` | probabilities from the Decisions API, one event per call (about $0.13 per run) |
| `models.explanation` | writes the "written after the decision" explanation for a chosen trade |
| `models.pricing` | for cost estimates in run logs. Decisions pricing is built in |
| `models.*.buffer` | milliseconds to wait after each API call of that role before its next call starts, so a run stays under OpenAI's rate limit. Calls of a role run one at a time when it is set; 0 or missing means no wait |
| `markets` | markets closing 1–24h from now, sports excluded |
| `eligibility` | the price must have a two-sided quote, a spread of at most 10¢, a YES ask between 20¢ and 80¢, and some 24h volume |
| `strategy` | a trade needs at least 5% EV per dollar after fees, a disagreement of 5+ points, and confidence of at least 0.25 |
| `schedule` | daily run at 10:00, settle every 15 minutes, price snapshots hourly (New York time) |
| `kalshi.environment` | only matters in LIVE mode |

The database path isn't set, so it defaults to `data/kalshi.db`.

Lock down the secrets file:

```sh
chmod 600 .env
```

## 4. Check it works

```sh
node src/cli.ts migrate         # creates data/kalshi.db
node src/cli.ts feeds list      # should show 20 feeds
npm test                        # all tests pass, offline
node src/cli.ts run --dry-run   # full pipeline with real OpenAI calls, records no trade
```

The dry run takes a few minutes the first time, while it caches Kalshi event details. It should end with a decision and a line like:

```
Prediction prompt cache: ... input tokens cached (9x%)
```

A dry run doesn't start the experiment (day 1 is the first real run).

## 5. DNS

Add one record at your DNS provider for `elliscode.com`:

| Type | Name | Value | TTL |
|---|---|---|---|
| CNAME | `paper.kalshi` | `android.elliscode.com` | 300 |

A CNAME to `android.elliscode.com` keeps both names pointing at the same home IP. When that A record is updated, this one follows automatically.

If your provider doesn't allow a CNAME here, use an A record for `paper.kalshi` with the same IP address as `android.elliscode.com`.

Check that it resolves (this may take a few minutes):

```sh
dig +short paper.kalshi.elliscode.com
```

The output should end with the same IP as `dig +short android.elliscode.com`.

The login only issues codes to the home network: private LAN addresses, or whatever IP `paper.kalshi.elliscode.com` resolves to. So this record also tells the app what "home" is.

## 6. Router

**If this Mac already serves `android.elliscode.com`,** you don't need to change anything. TCP 443 is already forwarded to it.

**If it doesn't:**
- Forward TCP 443 on the router to this Mac's LAN IP.
- Give the Mac a DHCP reservation so its LAN IP doesn't change.

## 7. Caddy

One Caddy should own port 443. If this Mac already runs android-on-kaios's Caddy, add this site to **that** Caddyfile (`~/git/android-on-kaios/Caddyfile`), below the existing `android.elliscode.com` block:

```caddyfile
paper.kalshi.elliscode.com {
	reverse_proxy 127.0.0.1:8090
}
```

Port 8090 is the kalshi-bot server (`port` in `config.json`). The android server stays on 8080, so the two don't clash.

Then validate and reload the running Caddy. Reloading doesn't drop existing connections:

```sh
cd ~/git/android-on-kaios
caddy validate --config Caddyfile
caddy reload --config Caddyfile
```

Caddy gets the Let's Encrypt certificate for the new name by itself on the first request.

**If no Caddy runs on this Mac yet:**
1. Install Caddy with `brew install caddy`.
2. Run this repo's own `Caddyfile`, which has the same block, in its own terminal window and leave it open:

   ```sh
   cd ~/git/kalshi-bot
   caddy run --config Caddyfile
   ```

## 8. Start it

Open a terminal window for the server and leave it open:

```sh
cd ~/git/kalshi-bot
nvm use            # Node 24 from .nvmrc, needed in each new terminal
npm start
```

`npm start` runs `node src/cli.ts serve`: the dashboard server and the scheduler. Its output (scheduler start, run output, login codes) prints in this window.

- **To stop it,** press Ctrl+C in that window. Closing the window stops it too.
- **It doesn't restart itself.** If it crashes, or the Mac restarts, run `npm start` again.
- **The daily run** happens at 10:00 New York time. The first real run is day 1.
- **To start today instead,** run `node src/cli.ts run` once by hand from a second terminal.
- **The resolve job** settles positions every 15 minutes.

To also keep a copy of the output in a file, start it this way instead:

```sh
mkdir -p logs && npm start 2>&1 | tee -a logs/server.log
```

## 9. Check that it's working

From a second terminal:

```sh
cd ~/git/kalshi-bot
node src/cli.ts status          # day, bankroll, open positions, last run
curl -sI https://paper.kalshi.elliscode.com | head -1   # expect HTTP/2 200
```

To log in to the dashboard:
1. From a device on the home Wi-Fi, open `https://paper.kalshi.elliscode.com`.
2. Find the 8-digit code in the server's terminal window, in a line like `[login] code 12345678 for 192.168.x.x (home)`.
3. Enter the code. The session lasts 4 months and then works from anywhere.

If the site doesn't open from home but works over mobile data, your router can't loop the public address back to the LAN. The android-on-kaios Caddyfile has a commented-out LAN-address block that solves the same problem.

## Day to day

| Task | Command |
|---|---|
| Status | `node src/cli.ts status` |
| Watch output | the server's terminal window |
| Settle positions now | `node src/cli.ts resolve` |
| Stop the server | Ctrl+C in the server's terminal window |
| Restart the server | Ctrl+C, then `npm start` in the same window |
| Log out all dashboard sessions | `node src/cli.ts auth revoke-all` |
| Back up the database | `mkdir -p backups && sqlite3 data/kalshi.db ".backup backups/kalshi-$(date +%F).db"` |

To update the code mid-experiment:
1. Stop the server with Ctrl+C.
2. `git pull && npm ci`
3. `npm start`

Migrations run automatically on start.

There's no end date: it keeps predicting and trading every day until you stop the server. The only automatic stop is the bankroll falling below $1 (the smallest bet) with no positions left open. If you stop it, positions that are still open won't be settled by the bot, so check `status` first and stop once none are open.

## Switching to live

Do this only once the paper run has convinced you. Paper mode stays available: switching back is a config change.

### 1. Demo key (fake money)

1. Create a Kalshi **demo** account at `demo.kalshi.co`. Kalshi's help center has a step-by-step guide. Demo and production accounts and keys are separate.
2. In the demo account's settings, create an API key. Choose Ed25519 if offered; RSA also works.
3. Save the private key file outside the repo and lock it down:

   ```sh
   mkdir -p ~/.config/kalshi-bot
   mv ~/Downloads/<downloaded key file> ~/.config/kalshi-bot/kalshi-demo.key
   chmod 600 ~/.config/kalshi-bot/kalshi-demo.key
   ```

   The app refuses a key file that other users can read.
4. Add to `.env`:

   ```sh
   KALSHI_API_KEY_ID=<the key id Kalshi shows>
   KALSHI_PRIVATE_KEY_PATH=/Users/<you>/.config/kalshi-bot/kalshi-demo.key
   ```

5. Check the key. This is read-only and works while still in PAPER mode:

   ```sh
   node src/cli.ts live check
   ```

   It prints the demo balance and positions, and whether LIVE could start on the current database.

### 2. Test orders by hand (demo)

Pick a liquid demo market and place one YES and one NO contract. `--price` is the price of the side you're buying:

```sh
node src/cli.ts live order-test --ticker <TICKER> --side yes --count 1 --price 0.55
node src/cli.ts live order-test --ticker <TICKER> --side no --count 1 --price 0.50
```

For the NO order, check the output says the fill is `NO` and `Position now: ... NO`. Kalshi's current order format expresses NO as selling YES, so this is the step that proves the bot's NO orders do what it thinks. If anything says `WARNING`, stop and investigate before going further.

### 3. Run LIVE on demo for a few days

The paper experiment keeps its database (`data/kalshi.db`). LIVE gets its own.

1. In `config.json`:

   ```json
   "mode": "LIVE",
   "dbPath": "data/kalshi-live-demo.db",
   "kalshi": { "environment": "demo" }
   ```

2. In `.env`: `KALSHI_LIVE_TRADING=enabled`
3. Restart the server: Ctrl+C in its window, then `npm start`. The startup line `Listening on ... [LIVE · DEMO]` confirms the mode, and the dashboard badge changes.
4. Each day, check `node src/cli.ts live status`. Reconciliation should say OK. A mismatch pauses trading with the reason; fix it on Kalshi, then `node src/cli.ts live resume`.

### 4. Production (real money)

1. Create an API key on your **production** Kalshi account. Deposit the amount you're prepared to lose. The bot sizes bets from its own $10 experiment ledger, not from the account, so extra money in the account is never bet.
2. Save it as `~/.config/kalshi-bot/kalshi-prod.key`, `chmod 600`, and point `.env` at it:

   ```sh
   KALSHI_API_KEY_ID=<production key id>
   KALSHI_PRIVATE_KEY_PATH=/Users/<you>/.config/kalshi-bot/kalshi-prod.key
   KALSHI_PRODUCTION=yes-real-money
   ```

3. In `config.json`: `"dbPath": "data/kalshi-live.db"` and `"kalshi": { "environment": "production" }`.
4. Run `node src/cli.ts live check`, then restart the server (Ctrl+C, `npm start`). The dashboard badge turns red: **LIVE · REAL MONEY**.

**To stop trading immediately:** `node src/cli.ts live pause "reason"`. To go back to paper, set `"mode": "PAPER"` and `"dbPath": "data/kalshi.db"`, then restart.

## Paper and live side by side

You can keep the paper instance running and add a live one next to it. Each instance is its own folder, with its own config, secrets, database, port, hostname and terminal window.

| | Paper (existing) | Live (new) |
|---|---|---|
| Folder | `~/git/kalshi-bot` | `~/git/kalshi-bot-live` |
| `mode` | `PAPER` | `LIVE` |
| `port` | `8090` | `8091` |
| `publicHost` | `paper.kalshi.elliscode.com` | `kalshi.elliscode.com` |
| `dbPath` | `data/kalshi.db` | `data/kalshi-live-demo.db`, later `data/kalshi-live.db` |
| `schedule.dailyRun` | `0 10 * * *` | `15 10 * * *` (staggered, so the two don't hit Kalshi's rate limit together) |

Leave the paper instance exactly as it is. For the live one:

1. **Clone and install:**

   ```sh
   cd ~/git
   git clone <this repo's URL> kalshi-bot-live
   cd kalshi-bot-live
   nvm use && npm ci
   ```

2. **Secrets:** copy the paper instance's `.env` (it has the OpenAI key), then add the Kalshi lines from "Switching to live" above:

   ```sh
   cp ../kalshi-bot/.env .env && chmod 600 .env
   ```

3. **Config:** copy the paper instance's `config.json`, then change these settings:

   ```json
   "mode": "LIVE",
   "port": 8091,
   "publicHost": "kalshi.elliscode.com",
   "dbPath": "data/kalshi-live-demo.db",
   "kalshi": { "environment": "demo" },
   "schedule": { "enabled": true, "dailyRun": "15 10 * * *", "resolve": "*/15 * * * *", "snapshot": "5 * * * *" }
   ```

4. **DNS:** add a second CNAME, `kalshi` → `android.elliscode.com`.
5. **Caddy:** add a second block to the existing Caddyfile, then `caddy validate` and `caddy reload` as in step 7. One Caddy serves both, so don't start a second one.

   ```caddyfile
   kalshi.elliscode.com {
   	reverse_proxy 127.0.0.1:8091
   }
   ```

6. **Check and test on demo:** run `node src/cli.ts live check`, then do the YES and NO `order-test`s from "Switching to live", all from inside `~/git/kalshi-bot-live`.
7. **Start it:** open a second terminal window and run `nvm use && npm start` from `~/git/kalshi-bot-live`. Leave the paper instance's window running.

Each dashboard has its own login: open `https://paper.kalshi.elliscode.com` for paper and `https://kalshi.elliscode.com` for live. Each instance prints its login codes in its own terminal window.

**Commands apply to the folder you run them in.** `node src/cli.ts status` in `~/git/kalshi-bot-live` shows the live instance. To restart one, press Ctrl+C in its window and run `npm start` again.

**To update the code,** stop both servers, run `git pull && npm ci` in **both** folders, then start both again.

**Only one LIVE instance per Kalshi account.** Reconciliation pauses trading when it sees a position it didn't open, so two live instances on one account would keep pausing each other. Paper instances have no such limit.
