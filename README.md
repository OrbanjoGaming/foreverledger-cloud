# ForeverLedger cloud snapshots

Keeps ForeverLedger's WoW: Forever auction prices up to date 24/7, and hosts the files its updater downloads.

About every 15 minutes a GitHub Action (`snap.ts`):

1. Loads the price history from the **history** release.
2. Asks Blizzard's API for new auction house snapshots (they appear about hourly) and updates the history.
3. Publishes `Data.lua.gz`, TSM's public region data, and new addon versions to the **live** release. The friends' installer is rebuilt with the current updater scripts.
4. Every 3 hours, sends a copy of `Data.lua.gz` to Supabase for first-version updaters, which can't update themselves. Remove this once nobody has one.

**Setup:** Settings > Environments > `every-15-min` > Wait timer: 15 minutes. Each run queues the next one, and the timer spaces them out.

No secrets are stored here: the job proves who it is with GitHub's OIDC token, and the backend holds the Blizzard API client.
Pricing data in `TSM.lua.gz` is from [TradeSkillMaster](https://tradeskillmaster.com)'s free public data.
