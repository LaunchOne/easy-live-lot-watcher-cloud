# Easy Live Lot Watcher Cloud

An always-on Railway companion for the Easy Live Lot Watcher Chrome extension. It monitors public Easy Live auction pages and sends Pushover alerts while the user's computer is asleep or closed.

Extension v0.7.7 falls back to local Pushover delivery whenever Railway is unavailable and directly tests the phone-alert route during readiness checks. Service v1.1.13 reconstructs the main timed catalogue from the saved auction and sale-day identifiers when an imported watch supplied an individual lot URL, allowing off-page and ended lots to be resolved and retired. Service v1.1.12 makes catalogue navigation lighter, retries a timed-out page once with a clean browser session, and treats one isolated cloud failure as a silent retry. A continuing outage is surfaced after confirmation, with only the initial alert and the existing ten-minute reminder. Service v1.1.11 resolves off-screen Easy Live timed lots through the already-open browser session before requesting their read-only countdown, covering catalogues whose API results omit deadlines and whose server requests behave differently in Railway. Extension v0.7.6 keeps the most urgent active auction under **Current auction** while the user browses elsewhere and carries Railway timed deadlines into both popup views.

Service v1.1.2 detects historical timed sales that older extension versions accidentally submitted as live auctions. Explicit **Auction ended**, **Sale ended** and historic **Sold for** evidence retires those records automatically. It also parses sale dates from server-rendered Easy Live pages, including white-label auction-house sites.

Service v1.1.1 derives Easy Live's live-bidding route from the catalogue's unique sale route when the site does not render a visible **Bid Live** link. It reads the current live lot from that page, keeps the extension's live countdown current, and retires live-sale records more than 72 hours after their advertised start. Version 0.7.1 also stops treating the auction-house identifier reused in Wellers URLs as a unique live-sale identity, preventing current and historical auctions from being merged.

Service v1.1.0 monitors live watches whether they were prepared from the scheduled catalogue or added directly from the **Bid Live** page. It records an authenticated Pushover delivery audit for every auction alert and includes scheduled-live readiness tracking. It also removes confirmed-ended timed lots, passed live lots, completed auctions and empty stale records automatically. Public health counts represent active monitoring only and include separate live/timed totals.

## Safety boundaries

- Public auction information only.
- No auction-house usernames, passwords, cookies or account sessions.
- No payment information.
- No automated bidding or bid-button interaction.
- API and Pushover credentials are Railway variables and must never be committed.

## Railway deployment

1. In Railway, create a project from this GitHub repository.
2. Add a persistent volume and mount it at `/data`.
3. Add these service variables:

   - `CLOUD_API_KEY`: a random value of at least 24 characters.
   - `PUSHOVER_USER_KEY`: the Pushover account User Key.
   - `PUSHOVER_APP_TOKEN`: the Pushover application API token.
   - `PUSHOVER_PRIORITY`: optional; defaults to `1`.
   - `DATA_FILE`: optional; defaults to `/data/state.json`.
   - `POLL_INTERVAL_SECONDS`: optional; defaults to `30` and cannot be lower than `15`.
   - `AUCTION_CHECK_TIMEOUT_SECONDS`: optional; defaults to `180` seconds.

4. Generate a public Railway domain for the service.
5. Confirm `https://YOUR-DOMAIN/health` returns JSON with `"ok": true`.
6. Install extension v0.7.7, enter the Railway URL and `CLOUD_API_KEY`, then use **Save & test cloud**.

Do not place secrets in this repository. The `.env.example` file contains names only.

## Monitoring behaviour

The extension sends the service a complete watch-list snapshot. Removing a watch locally removes it from Railway on the next synchronization. Railway checks active auctions every 30 seconds by default, persists alert de-duplication state on the `/data` volume and stops scanning auctions confirmed complete.

Timed alert stages send once even when a deadline is extended. If monitoring starts late, only the nearest useful stage is sent. Live lots use catalogue order where available, including lettered lot numbers.

An auction-page failure sends at most two Pushover warnings for one continuous incident: an initial warning and one reminder after 10 minutes. Further warnings remain suppressed until the page has been healthy continuously for 10 minutes and a new incident begins. Scheduled live auctions also receive a single readiness warning when their current-lot feed has not appeared within 15 minutes of the advertised start.

## API

`GET /health` is public for Railway health checks. All `/api/*` routes require `Authorization: Bearer CLOUD_API_KEY`.

- `PUT /api/sync` replaces the complete watch configuration.
- `GET /api/status` returns runtime status, active watch summaries, pre-auction readiness state and the recent Pushover delivery audit.
- `POST /api/test` sends a Pushover test.
- `POST /api/check` triggers an immediate monitoring pass.

## Local tests

```bash
npm test
```

## Reliability update (cloud 1.2.0)

The service reads the existing format-1 state file, including sent stages and completion records. Keep the same volume and DATA_FILE. Before a production rollout, verify the mount, back up the current volume, and compare active lot identities and sent stages before and after. Use an isolated copy for drills. Railway can briefly interrupt checks while reattaching a volume, so roll out between bidding windows.

Each lot alert is checkpointed before sending and again on provider acceptance. A pending stage is reconsidered against a fresh auction check. Timed deadlines, passed lots and superseding stages limit retries. If the provider accepted a request but its response was lost before the checkpoint, a duplicate is possible. Ordinary alerts retain their existing priority. The optional v0.7.8 extension adds a Must-bid checkbox under the lot's Alerts button for short-lived Pushover acknowledgement requests in cloud mode. Receipt outcomes are recorded in the private event history. The current extension can keep running with this backend.

A pre-sale test runs once per published start when a watched sale is checked in the 15 minutes before it starts. Readiness warnings retry when rejected. The worker reopens stale live pages, relaunches disconnected browsers and exits for Railway to restart if a check remains stuck beyond its recovery window.

Public GET /health/alerts returns aggregate counts and HTTP 503 on degraded alert coverage. The existing /health and private /api/status routes remain compatible. See diagnostics and preflights in /api/status for investigation.

### Independent one-minute monitoring

Deploy monitor/wrangler.toml to a Cloudflare Workers account independently of Railway. Set PUSHOVER_USER_KEY and PUSHOVER_APP_TOKEN as Worker secrets (a separate Pushover application is preferable). From the monitor directory use wrangler secret put for each and wrangler deploy. The scheduled Worker uses one SQLite-backed Durable Object for incident state. Two consecutive failed checks trigger a single warning, followed by one recovery message. A rejected external push is retried on the next check. It uses the public aggregate endpoint and has no authority to change watches. A Pushover-wide outage also affects this route. Enable the monitor after the upgraded endpoint is live.
