# Codex weekly pacing

This fork applies a cumulative budget to automated Codex mesh assignments and idle assistant reviews. It implements the pacing idea from [Squad](https://github.com/josemodena/squad/blob/main/docs/reference/configuration.md) independently. No Squad installation is required.

Each 24-hour period starts relative to the account's weekly reset. New assignments wait at 9%, 18%, 27%, 36%, 45%, 54% and 60% total weekly usage. Personal use counts. Unspent points carry forward until reset. Edit DAILY_POINTS and WEEKLY_CEILING in packages/daemon-core/src/quota/codex-pacing.ts and rebuild to change these limits. Existing machine reserves can impose stricter restrictions.

Missing, expired, failed or more than 20-minute-old weekly readings hold new automatic work. A local rollout older than five minutes triggers an account lookup on the next Codex probe. Keep quota tracking on. After reset a current reading is required. Look for codex_quota_unverified or codex_weekly_pacing when diagnosing a wait.

This is admission control. Running sessions, simultaneous claims, manual coordinator starts and independent tools can still spend quota. No deductions are reserved for in-flight work. Use one host and one worker initially. Select Codex only in the routing slots if other provider charges are unwanted. Confirm the dashboard matches your account and test a small job before adding more projects.

## Running the fork

Use a persistent workstation or Linux VM with Git, Node 22, npm and a signed-in Codex CLI. Run as an unprivileged user. Use a private tunnel to the local dashboard. Keep credentials out of Git.

```sh
git clone --recurse-submodules https://github.com/robotmusician/adhdev.git
cd adhdev
npm ci
npm run build
node packages/daemon-standalone/dist/index.js --no-open
```

Use the built fork for the service. Installing the upstream npm package does not include these changes. Configure separate project workspaces and their coordinator in the dashboard. Keep automatic approvals disabled during validation. Only provision a host with access to repositories you intend to manage.
