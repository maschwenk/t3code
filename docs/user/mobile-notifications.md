# Mobile notifications

Get push alerts, Live Activities, and home-screen widgets on iOS and Android when agents finish, fail, or need your approval or input.

## Prerequisites

- Sign in to **T3 Connect** on both your phone and host machine (direct/Tailscale connections alone do not deliver background push notifications).
- Enable **Publish agent activity** in **Settings → Sharing & access** on the host.
- Enable **Device Notifications** in **Settings → Notifications** on mobile (Android requires Android 7.0+ and Google Play services).

## Live updates and widgets

- **Live progress**: Enable **Live Activity Updates** (iOS), **Agent Live Updates** (Android 16+, check **Live Update Settings** if missing), or **Ongoing Agent Activity** (older Android). Finished results stay visible for up to 15 minutes.
- **Silent live updates (Android 8+)**: Keep **Ongoing agent activity** on and disable **Agent alerts** in Android system notification settings.
- **iOS widget**: Add the **Agent Activity** widget to your Home Screen or Lock Screen (refreshes when you open T3; marks unfinished work stale after 10 minutes).

## Alert content

- **Only alert on news**: Turn it on for your environment in **Settings → General → Notifications** on web or desktop to skip routine check-ins. When an agent finishes a turn you didn't start, such as a scheduled task or a pull request wake-up, Claude Sonnet reads the reply and alerts only when it has news. Without a Claude provider, your text generation model reads it instead. A quiet result drops off ongoing activity instead of showing as finished. Desktop and in-app alerts follow the same verdict, and turns you start always alert.
- **Summarize phone alerts**: On an app signed by your own Apple team, where each computer sends its own alerts, a finished thread's alert says what the agent did in one sentence your text generation model writes from its reply. Turn it off in the same section to show the reply's first sentence instead, with no model call. An alert for a question shows the question, and an approval shows what the agent wants to run or change.

## Notes

- Ordinary alerts are muted while the mobile app is in the foreground, though viewing a thread on another device does not silence your phone.
- Force-stopping T3 Code in Android system Settings pauses push delivery until you reopen the app.
