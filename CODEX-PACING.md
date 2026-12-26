# Windows 10 local server and weekly budget

Use the fork's built daemon, since a global upstream npm install omits this policy. A normal user account is enough. Keep the dashboard on 127.0.0.1. Do not expose it through firewall or router changes.

## Setup for a local or remote Codex session on the PC

Check Windows, Git, Node 22.x, npm, and a signed-in Codex CLI (codex login status). If a prerequisite is missing, use the official distribution, prefer user-local installation, and let the user handle sign-in. Keep existing Node versions and personal repositories intact. Use a fresh short checkout path without percent signs. Inspect the checkout before running project scripts. From PowerShell, for a new installation:

```powershell
git clone --recurse-submodules https://github.com/robotmusician/adhdev.git "$HOME\adhdev-local"
Set-Location "$HOME\adhdev-local"
node scripts/pc-server.mjs setup
```

Setup checks the submodule and login, runs npm ci and npm run build, starts the server in the foreground, then installs a per-user Windows Startup command after an HTTP response. For a remote session, run setup in a separate PowerShell window or use Start-Process node with the argument list scripts/pc-server.mjs,setup and the checkout as working directory. Watch build logs. The daemon must keep running after the installation session ends.

Verify http://127.0.0.1:3847/ in a browser, confirm the owning process and loopback binding, check the Startup file ADHDev-local.cmd and confirm that the dashboard sees Codex and current weekly usage. Do not enable automated work until readings are verified. Use one small test job before onboarding more repositories. Use Codex-only slots to avoid other providers. Never commit credentials.

The server runs while the PC is awake and signed in. Close the server console to stop it. To restart, run node scripts/pc-server.mjs start. To remove sign-in launch, run node scripts/pc-server.mjs disable-login. This does not stop the current session. To restore it use enable-login.

## Account-wide pacing

The gate uses total weekly Codex usage including personal requests, across all projects sharing the account. Each reset-relative day unlocks one seventh of the weekly budget, rounded down to whole percentage points, minus five points held for that day. Yesterday's unused five points become eligible at the next day boundary. The normal cumulative limit is capped at 85%. Future days' budget remains protected separately.

Using America/Denver local time, the limit rises to 90% at 8 pm the evening before the last noon preceding reset, then to 95% at that noon. For a morning reset this uses noon on the preceding date. No rollover until a fresh reading confirms the new window. These releases supersede the normal daily limits.

Missing, invalid, failed or over-20-minute-old weekly samples hold automated Codex mesh assignments and idle assistant reviews. Explicit machine or account overrides can be stricter. Check for codex_quota_unverified or codex_weekly_pacing. This is a start check, not a kill switch. Simultaneous claims, running sessions, manual work and independent tools can overshoot.

The policy independently implements the cumulative pacing idea from [Squad](https://github.com/josemodena/squad/blob/main/docs/reference/configuration.md). See packages/daemon-core/src/quota/codex-pacing.ts.


## Task-specific Codex reasoning

The local server launcher enables `ADHDEV_CODEX_ADAPTIVE_REASONING=1`. Classify tasks honestly: `easy` uses low effort for deterministic checks and small bounded edits, `medium` uses medium for ordinary implementation/validation, and `difficult` uses high for complex debugging, architecture or unclear evidence. `freeform` uses medium unless overridden. An explicit per-task `thinkingLevel` or configured difficulty-preset effort wins. The selected node slot still controls model and capacity; a generic slot's fixed thinking value does not force every adaptive Codex task to use that value. Other providers and standalone daemon launches without this opt-in retain their prior behavior.

Queue claims and direct managed dispatch reject unknown or mismatched Codex worker effort (`thinking_level_mismatch`) rather than silently assigning work at the wrong setting. Reuse a matching idle worker; for an unpinned task allow normal auto-launch to request the correct effort. A session-pinned follow-up with a mismatch stays pending until the coordinator deliberately resolves the pin or sets a suitable effort; do not clear a pin automatically. Model, quota pacing, capacity, and ownership gates still apply. Check launch and task-dispatch records for the resolved effort and confirm the local Codex control value where available; a requested launch level is not proof of the live setting.

After upgrading this fork, rebuild the daemon before starting it. Check an easy, ordinary, and difficult disposable task using the dashboard or queue logs (without changing real project data). Ensure different effort values appear, a mismatched idle session cannot claim, and quota pacing is unchanged. Direct sends must target a verified matching worker; otherwise enqueue with the correct difficulty. To disable this policy temporarily, set `ADHDEV_CODEX_ADAPTIVE_REASONING=0` before launching the server.
