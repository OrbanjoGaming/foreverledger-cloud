# ForeverLedger cloud snapshots

Scheduled GitHub Action that keeps ForeverLedger's WoW: Forever auction price history
building 24/7, even when the publisher PC is off. Every 20 minutes it:

1. Loads the saved auction history from the ForeverLedger backend.
2. Downloads any new Blizzard auction house snapshots, using the PC updater's own
   `Blizzard.ps1` / `FLCore.cs` (from the updater bundle it publishes).
3. Saves the history and publishes `Data.lua` for every ForeverLedger user.

No secrets are stored here: the workflow proves who it is with GitHub's OIDC token,
and the backend holds the Blizzard API client.
