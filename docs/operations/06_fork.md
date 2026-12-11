# Fork operations

These notes cover tooling that exists only in this fork (maschwenk/t3code).

## Running your own fork as the daily app

Working on T3 Code from inside the dev runner breaks the app you are using. Instead,
install a packaged build of your fork and keep the dev runner for worktrees:

```sh
vp run fork:install
```

This builds the current checkout as `T3 Code (Fork)` with its own bundle id and no update
feed, signs it with a `Developer ID Application` identity from the keychain (or an `Apple
Development` one when that is all there is), replaces
`/Applications/T3 Code (Fork).app`, and relaunches it. It reads `~/.t3/userdata` like any
installed build. To carry a dev server's data over once, quit that dev app and run:

```sh
vp run fork:migrate
```

Then iterate in linked worktrees, whose dev servers keep their own `.t3`, and rerun
`fork:install` from `main` to pick up merged work.

Quitting the app ends every agent turn and terminal inside it, so when the app is running the
install step moves to a detached process and the command returns. That process waits until no
agent turn is working, or 2 minutes at most, then quits, replaces, and relaunches the app; turns
waiting on an answer or approval don't hold it up. With many agents running, some turn is almost
always working, so a longer wait rarely ends early. `--grace` sets that limit (`--grace 45`,
`--grace 90s`, `--grace forever`), and `--now` skips the wait. If the app refuses the quit
request, the installer sends it SIGTERM, which runs the same clean shutdown. Turns the quit cuts
short are continued by the app after it relaunches, as with any restart when **Continue threads
after restarts** is on (the default). The installer records them in
`release/fork/restart-<time>.json` before quitting, then checks that each was continued and shows
a notification with the result. A turn the app did not continue (the thread is snoozed, settled
or archived, or its project turned continuing off) is listed with a `t3 thread send` command to
continue it by hand.

The quit also stops background commands and watchers, delegated tasks, and PR and command
watches. The installer records those too, and two minutes after the relaunch and again ten minutes
later it checks that each came back or that its agent was told it stopped: delegated tasks
continued in their own threads, questions to you are still waiting, watches still run, no
schedule is overdue, no cut turn is stuck, and no continued turn failed. An agent left in the dark
gets one message in its thread saying what stopped, so it doesn't keep waiting on it. The results
go in the same `restart-<time>.json` and the log, and a notification appears only when the ten-minute
check still finds a problem. Its log is `release/fork/install.log`, and a later run replaces an
install still waiting. `--build-only` followed by `--skip-build` splits building from installing. T3
Connect's
public identifiers are compiled in, from `.env.example` when the shell and `.env` don't set them;
the install refuses a bundle without them unless `--allow-no-connect` is passed, and after
relaunching it waits for Connect to report reachable. Ad-hoc signed builds re-prompt for Keychain
and privacy permissions after every install, which a keychain identity avoids. The 1Password app
connects to T3 as a browser only with a Developer ID signature, after adding the app under
1Password Settings → Browser → Add Browser; its extension then unlocks with the app instead of
locking on every restart.

### Restore points and rollback

Before it replaces the app, the installer saves a restore point in `~/.t3/backups`: the old app,
plus copies of `~/.t3/userdata` (database, settings, secrets), `~/.t3/tools` (managed agent
runtimes) and the Electron profile (`~/Library/Application Support/t3code-v2`). The copies are
APFS clones, so they take seconds and use disk space only as the live files change afterwards.
A newer build can migrate the database in ways an older build can't read, which is why the data
is saved along with the app. The two newest restore points are kept; `--no-restore-point` skips
saving one.

```sh
vp run fork:install --list-restore-points
vp run fork:rollback                      # newest restore point
vp run fork:rollback fork-install-<time>  # a specific one
```

A rollback quits the app (from a detached process when the app is running, logging to
`~/.t3/backups/rollback.log`), moves the current app and data to `~/.t3/backups/rolled-back-<time>`
so the rollback can itself be undone, puts the restore point's copies back, and relaunches.
Anything done in T3 between the install and the rollback stays in that `rolled-back-` folder,
not in the restored app. Delete it once you no longer need it.

## Computer use dev harness

macOS grants Accessibility and Screen Recording to the app that launched a process, so a
coding agent's own shell cannot exercise computer use. On macOS, the running dev desktop app's
backend holds the grants. [computer-use-dev.ts](../../scripts/computer-use-dev.ts) calls that
backend's computer tools as the "Dev harness" agent:

```sh
node scripts/computer-use-dev.ts smoke                      # Calculator computes 7 + 8 = 15
node scripts/computer-use-dev.ts bakeoff                    # 11 tasks on a background Chrome page
node scripts/computer-use-dev.ts snapshot Calculator
node scripts/computer-use-dev.ts action '{"steps":[{"ref":12,"action":"click"}]}'
node scripts/computer-use-dev.ts snapshot TextEdit --image /tmp/textedit.png
node scripts/computer-use-dev.ts preview --thread <id> preview_open '{"url":"https://example.com"}'
```

It reads the server origin from the main checkout's `.t3` (override with `--home`), issues a
day-long admin session for itself, and keeps the token in the system temp directory.
`action` defaults to the latest snapshot the harness took. `preview` calls one `preview_*` or
`t3_preview_*` tool as the dev database thread `--thread` names, with no run in progress, and
the dev desktop app draws those tabs like any thread's. Only development servers accept
the harness, and only over direct loopback requests. Computer access must be enabled in the
app's settings, with the target app allowed. A `vp run dev:server` started from a T3 Code
terminal also has the grants, since macOS credits them to the app that started the shell; pass
it `--home .t3`.

`bakeoff` serves [computer-use-bakeoff.html](../../scripts/computer-use-bakeoff.html), opens it
in Google Chrome with the harness's own profile and in the background, then runs button, canvas
point, hover, typing, Return, scroll, drag and select tasks through `computer_action`. Quit any
other Chrome first, since computer tools find apps by name, or keep it open and pass another
Chromium app with `--browser`, such as Playwright's
`~/Library/Caches/ms-playwright/chromium-<n>/chrome-mac-arm64/Google Chrome for Testing.app`.
A brand-new profile can miss the page on its first run or two while a managed extension opens
its welcome tab; run it again. The page logs every DOM event with
`isTrusted`. A task passes when the page logged the expected trusted events, shows the result
at the end, and the user's pointer and front app never moved. The table also lists each
`computer_action` response's size and delivery path.

## Passkeys without the managed capability

With neither a Developer ID passkey capability nor the macOS Browsers Passkeys entitlement (see
[Release Runbook](./03_release.md)), the in-app browser refuses a page's passkey sign-in or
registration at once. Chromium has no passkey sheet of its own there, and password manager
extensions such as 1Password hand requests back to the browser when their prompt closes, so the
page could otherwise wait forever.
