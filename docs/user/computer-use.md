# Computer use

Computer use lets Claude Code and other agents inspect and operate native macOS apps on the
machine running your T3 environment, while you keep working in other apps. It works through the
same agent connection when you send instructions from another computer or your phone.

In **Settings → Devices → Computer use**, select the environment and enable **Agent computer
access**. Enable **Allow all computer apps** to let agents use any app without per-app approval,
including apps you install later. To limit access, leave it off and add exact names to **Allowed
computer apps**. macOS must grant Accessibility permission to the host runtime; T3 does not
grant or bypass operating-system permissions for you. If agents still report missing
Accessibility permission after a T3 update while System Settings shows it on, remove T3 from
**Privacy & Security → Accessibility** and add it again. The native accessibility library may also
require macOS Screen & System Audio Recording permission for text-only snapshots. This OS
permission does not enable T3's separate screen-capture setting.

## What agents can do

Agents can open an allowed app, read its controls, and act on them. Almost everything runs in the
background: the app stays behind your windows, your mouse does not move, and the keyboard focus
stays where you left it.

- **Open apps.** An agent can launch an allowed app or reopen its window without bringing it
  forward. If an app brings itself to the front anyway, T3 puts the app you were using back in
  front.
- **Read apps.** Snapshots list the app's controls, its menu bar, and which app is in front. Large
  apps such as browsers, Slack and Finder skip unnamed layout containers and anything scrolled out
  of view, and agents can search by text or role, focus on one part of a window, or page through
  long lists.
- **Act.** Agents press buttons, enter text, choose menu commands, invoke the actions a control
  offers (expand, increment, scroll into view, and so on), scroll by pages, and press keys such as
  Return, Tab, Escape, arrows, and shortcuts like ⌘N. Keys go only to the target app, not to the
  app you are typing in. The Apple menu and the app's Services menu stay out of reach, shortcuts
  included, because they act outside the allowed app.
- **Several steps at once.** An agent can send up to 20 steps in one call, such as entering a
  calculation or filling a field and pressing Return. Each step checks that its control is still
  the one the agent saw, and the batch stops at the first change it cannot account for. The agent
  then sees the app's new state in the same response, so routine sequences take one round trip
  instead of one per click.

When the environment runs in the T3 desktop app, an agent cursor shows where each action happens.

Hovering, double-clicking, dragging, exact wheel scrolling and clicking things that offer no
accessibility action also run in the background: the agent sends them to the app's own window, so
the app stays where it is and your pointer does not move. For canvases, games and custom controls
without usable controls, agents can also click, hover or drag at a position in the app's window
image, which requires **Allow computer screen captures**. A few controls ignore input sent this
way; for those the agent can use your real pointer instead:

- If the app is already in front and nothing covers the target, the gesture runs right away.
- Otherwise, with **Let agents briefly take over the pointer when you're idle** on (the default),
  and you have not touched the mouse or keyboard for about three seconds, the agent brings the app
  forward for that one gesture, then puts your pointer back and returns the app you were using to
  the front. If you move the mouse or type while this happens, the agent stops before acting, or
  leaves your pointer where you put it.
- If you are active, or the setting is off, the step stops and the agent switches to another
  approach or asks you.
- While an app has a password field active, macOS keeps the agent from bringing another app forward.
  The step stops and the agent tells you which app is holding it.

In a background Mac app, a shortcut runs the matching menu command; shortcuts that act on a text
selection, such as Select All, may do nothing until the app is in front.

Turn off Agent computer access to block further calls and stop the remaining steps of one in
progress. To revoke access to one app, turn off **Allow all computer apps** and remove that app
from **Allowed computer apps**. These grants apply to agents
across the selected environment.

**Allow screen captures** is a separate opt-in that requires Screen Recording permission. A capture
shows only the target app's window, even when other windows cover it. Keep it off for text-only
control. Password controls are omitted from accessibility snapshots; screenshots are not redacted.
Complete logins yourself.

## Browser and remote work

For websites, use the existing **Browser** panel and ask Claude to use its browser tools. The browser
has navigation, screenshots, semantic locators, typing, scrolling and recording, with an animated
agent cursor and click feedback. Desktop browser profiles remain separate from the native app allowlist.

Agents can hand click-through navigation ("open the billing settings") to TypeSafe's Jev, which
picks each click in about a third of a second. It needs a `~/.config/jev-browser-use/config.json` naming
the provider (`typesafe` or `openrouter`) and an `envFile` that holds its API key. To use another
gateway, also set `endpoint` to its URL and `keyName` to the variable in `envFile` that holds its key.
The page contents of those steps go to that provider.

Connect through [remote access](./remote-access.md) to steer Claude on the host. Native computer-use
actions run on the environment machine, not on the phone or computer viewing the chat. The host must
remain running and its desktop session unlocked: while the screen is locked, apps report no windows.

## Current limits

macOS is supported; Windows and Linux are not enabled. Apps without usable accessibility controls
need screen captures, and pointer gestures in them briefly take over the pointer as described
above. Live desktop video and phone takeover are not implemented. Key names follow the US keyboard
layout; agents enter text with typing, which works with any layout. Native mobile settings for
these grants are not yet available; configure them from web or desktop settings.
