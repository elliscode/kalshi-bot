# Initial setup

How to get the paper trader running on the Mac that will host it for the 30-day experiment, reachable at `https://kalshi.elliscode.com`.

The setup has four parts:

1. Install and configure the app.
2. Check that it works.
3. Set up DNS and Caddy.
4. Start it.

Everything runs under your user account. Nothing here needs `sudo`.

## 1. Mac settings

The scheduler only runs while you're logged in and the Mac is awake.

- **Automatic login:** System Settings → Users & Groups → "Automatically log in as" → your user.
- **No sleep:** System Settings → Energy → turn on "Prevent automatic sleeping when the display is off". A sleeping Mac skips the daily run.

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

Neither file is in git. Copy both from the machine where you did the dry runs, using `scp` or AirDrop rather than email or chat. Alternatively, create them fresh:

```sh
cp .env.example .env               # then set OPENAI_API_KEY=...
cp config.example.json config.json
```

If you create `config.json` fresh, add the pricing so run logs show costs. Also apply the settings you chose: a price band of 0.20–0.80 and a confidence threshold of 0.25.

```json
"models": {
  "summary": { "provider": "openai", "model": "gpt-6-luna" },
  "prediction": { "provider": "openai", "model": "gpt-6-luna" },
  "pricing": {
    "gpt-6-luna": { "inputPerMTok": 0.10, "cachedInputPerMTok": 0.01, "outputPerMTok": 0.50 }
  }
},
"strategy": { "minEvPerDollar": 0.05, "minEdgePts": 5, "minConfidence": 0.25 }
```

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

A dry run doesn't start the 30-day clock.

## 5. DNS

Add one record at your DNS provider for `elliscode.com`:

| Type | Name | Value | TTL |
|---|---|---|---|
| CNAME | `kalshi` | `android.elliscode.com` | 300 |

A CNAME to `android.elliscode.com` keeps both names pointing at the same home IP. When that A record is updated, this one follows automatically.

If your provider doesn't allow a CNAME here, use an A record for `kalshi` with the same IP address as `android.elliscode.com`.

Check that it resolves (this may take a few minutes):

```sh
dig +short kalshi.elliscode.com
```

The output should end with the same IP as `dig +short android.elliscode.com`.

The login only issues codes to the home network: private LAN addresses, or whatever IP `kalshi.elliscode.com` resolves to. So this record also tells the app what "home" is.

## 6. Router

**If this Mac already serves `android.elliscode.com`,** you don't need to change anything. TCP 443 is already forwarded to it.

**If it doesn't:**
- Forward TCP 443 on the router to this Mac's LAN IP.
- Give the Mac a DHCP reservation so its LAN IP doesn't change.

## 7. Caddy

One Caddy should own port 443. If this Mac already runs android-on-kaios's Caddy, add this site to **that** Caddyfile (`~/git/android-on-kaios/Caddyfile`), below the existing `android.elliscode.com` block:

```caddyfile
kalshi.elliscode.com {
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
2. Install the app with `./scripts/install-autostart.sh --with-caddy` in step 8. That runs this repo's own `Caddyfile`, which has the same block.

## 8. Start it

```sh
cd ~/git/kalshi-bot
./scripts/install-autostart.sh          # add --with-caddy only if step 7 said so
```

This installs a launchd agent that:
- runs the dashboard server and the scheduler;
- restarts them if they crash;
- starts them again at login.

Logs go to `logs/server.log`.

- **The daily run** happens at 10:00 New York time. The first real run is day 1 of 30.
- **To start today instead,** run `node src/cli.ts run` once by hand.
- **The resolve job** settles positions every 15 minutes.

## 9. Check that it's working

```sh
tail -f logs/server.log         # scheduler start, run output, login codes
node src/cli.ts status          # day, bankroll, open positions, last run
curl -sI https://kalshi.elliscode.com | head -1   # expect HTTP/2 200
```

To log in to the dashboard:
1. From a device on the home Wi-Fi, open `https://kalshi.elliscode.com`.
2. Find the 8-digit code in `logs/server.log`, in a line like `[login] code 12345678 for 192.168.x.x (home)`.
3. Enter the code. The session lasts 4 months and then works from anywhere.

If the site doesn't open from home but works over mobile data, your router can't loop the public address back to the LAN. The android-on-kaios Caddyfile has a commented-out LAN-address block that solves the same problem.

## Day to day

| Task | Command |
|---|---|
| Status | `node src/cli.ts status` |
| Watch logs | `tail -f logs/server.log` |
| Settle positions now | `node src/cli.ts resolve` |
| Restart the server | `launchctl kickstart -k gui/$(id -u)/com.elliscode.kalshi-bot.server` |
| Stop autostart | `./scripts/install-autostart.sh --uninstall` |
| Log out all dashboard sessions | `node src/cli.ts auth revoke-all` |
| Back up the database | `mkdir -p backups && sqlite3 data/kalshi.db ".backup backups/kalshi-$(date +%F).db"` |

To update the code mid-experiment:
1. `git pull && npm ci`
2. Restart the server (see the table).

Migrations run automatically on start. Re-run `install-autostart.sh` after upgrading Node, because the agent points at a specific Node binary.

After day 30, daily runs stop on their own. The resolve job keeps settling any positions still open, so leave it running until `status` shows none open.
