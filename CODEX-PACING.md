# Windows 10 local server and weekly budget

Use the fork's built daemon, since a global upstream npm install omits this policy. A normal user account is enough. Keep the dashboard on 127.0.0.1. Do not expose it through firewall or router changes.

## Setup for a local or remote Codex session on the PC

Check Windows, Git, Node 22.x, npm, and a signed-in Codex CLI (codex login status). If a prerequisite is missing, use the official distribution, prefer user-local installation, and let the user handle sign-in. Keep existing Node versions and personal repositories intact. Use a fresh short checkout path without percent signs. Inspect the checkout before running project scripts. From PowerShell, for a new installation:

```powershell
git clone --recurse-submodules https://github.com/robotmusician/adhdev.git "$HOME\adhdev-local"
Set-Location "$HOME\adhdev-local"
node scripts/pc-server.mjs setup
```

Setup checks the submodule and login, runs npm ci and npm run build, starts the server in the foreground, then installs a per-user Windows Startup command after a successful /health response with the launched daemon PID. For a remote session, run setup in a separate PowerShell window or use Start-Process node with the argument list scripts/pc-server.mjs,setup and the checkout as working directory. Watch build logs. The daemon must keep running after the installation session ends.

Verify http://127.0.0.1:3847/ in a browser, confirm the owning process and loopback binding, check the Startup file ADHDev-local.cmd and confirm that the dashboard sees Codex and current weekly usage. Do not enable automated work until readings are verified. Use one small test job before onboarding more repositories. Use Codex-only slots to avoid other providers. Never commit credentials.

The server runs while the PC is awake and signed in. Stop it intentionally with Ctrl+C in the supervisor console before updating the build (wait for active jobs to reach a safe checkpoint). To restart, run node scripts/pc-server.mjs start. To remove sign-in launch, run node scripts/pc-server.mjs disable-login. This does not stop the current session. To restore it use enable-login.

The launcher owns a local-only supervisor mutex at 127.0.0.1:3848 while running. It will not start a second daemon if either supervisor or daemon port is occupied. It verifies /health on 3847 against the launched process PID and saves timestamped supervisor lifecycle events to pc-server.log (rotated at 1 MiB, keeping one prior log). Daemon console output is not copied into this log. After an unexpected exit, the supervisor retries with exponential delay; five consecutive unstable launches pause recovery and return a failing exit code. A run lasting at least five minutes after verified startup resets the crash counter. A clean exit after verified startup or an intentional supervisor stop does not restart. If the process remains alive but health is unconfirmed, the supervisor logs the problem rather than killing a daemon that may still own running workers. Inspect the console, log, and running workers before manually restarting. An ordinary quota or claim hold does not cause a restart: it is not a process failure.

Windows sign-in startup is not an unattended system service: it cannot recover the PC from power loss, sleep, logout or loss of sign-in, and cannot restart a supervisor that is itself killed. Configure the existing host's power and sign-in settings deliberately rather than automatically exposing ports or bypassing authentication. Verify startup and non-duplicating worker recovery on the actual Windows PC before enabling automated work.

Run the isolated launcher regression suite using `node --test scripts/pc-server.test.mjs` on a disposable machine that has no other services on 3847 or 3848. It uses fake daemons, never launches Codex, and does not touch production state. POSIX signal recovery is tested in the fixture; Windows Ctrl+C and startup-file behavior require live acceptance.

## Account-wide pacing

The gate uses total weekly Codex usage including personal requests, across all projects sharing the account. Each reset-relative day unlocks one seventh of the weekly budget, rounded down to whole percentage points, minus five points held for that day. Yesterday's unused five points become eligible at the next day boundary. The normal cumulative limit is capped at 85%. Future days' budget remains protected separately.

Using America/Denver local time, the limit rises to 90% at 8 pm the evening before the last noon preceding reset, then to 95% at that noon. For a morning reset this uses noon on the preceding date. No rollover until a fresh reading confirms the new window. These releases supersede the normal daily limits.

Missing, invalid, failed or over-20-minute-old weekly samples hold automated Codex mesh assignments and idle assistant reviews. When the live app-server refresh reports lower weekly consumption than a valid overlapping local rollout still within the same 20-minute trust bound, the response is marked conflicting and automatic starts hold. The diagnostic shows both measured percentages and resets and whether plan continuity is known; it does not attribute the old rollout to the current account. A non-decreasing current response, a genuine rollover, or a fresh app-server response after that rollout ages out can release the hold under the existing pacing rules. No older usage is restamped as fresh. Explicit machine or account overrides can be stricter. Check for codex_quota_unverified or codex_weekly_pacing. This is a start check, not a kill switch. Simultaneous claims, running sessions, manual work and independent tools can overshoot.

The policy independently implements the cumulative pacing idea from [Squad](https://github.com/josemodena/squad/blob/main/docs/reference/configuration.md). See packages/daemon-core/src/quota/codex-pacing.ts.


## Task-specific Codex reasoning

The local server launcher enables `ADHDEV_CODEX_ADAPTIVE_REASONING=1`. Classify tasks honestly: `easy` uses low effort for deterministic checks and small bounded edits, `medium` uses medium for ordinary implementation/validation, and `difficult` uses high for complex debugging, architecture or unclear evidence. `freeform` uses medium unless overridden. An explicit per-task `thinkingLevel` or configured difficulty-preset effort wins. The selected node slot still controls model and capacity; a generic slot's fixed thinking value does not force every adaptive Codex task to use that value. Other providers and standalone daemon launches without this opt-in retain their prior behavior.

Queue claims and direct managed dispatch reject unknown or mismatched Codex worker effort (`thinking_level_mismatch`) rather than silently assigning work at the wrong setting. Reuse a matching idle worker; for an unpinned task allow normal auto-launch to request the correct effort. A session-pinned follow-up with a mismatch stays pending until the coordinator deliberately resolves the pin or sets a suitable effort; do not clear a pin automatically. Model, quota pacing, capacity, and ownership gates still apply. Check launch and task-dispatch records for the resolved effort and confirm the local Codex control value where available; a requested launch level is not proof of the live setting.

After upgrading this fork, rebuild the daemon before starting it. Check an easy, ordinary, and difficult disposable task using the dashboard or queue logs (without changing real project data). Ensure different effort values appear, a mismatched idle session cannot claim, and quota pacing is unchanged. Direct sends must target a verified matching worker; otherwise enqueue with the correct difficulty. To disable this policy temporarily, set `ADHDEV_CODEX_ADAPTIVE_REASONING=0` before launching the server.
