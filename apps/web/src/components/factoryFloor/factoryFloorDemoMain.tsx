/* oxlint-disable t3code/no-untranslated-copy -- dev-only demo page, served by the dev server and never built */
import { createRoot } from "react-dom/client";
import { useState } from "react";
import "@fontsource-variable/inter";
import "../../index.css";

import { I18nProvider } from "../../i18n/I18nProvider";
import { startI18n, whenLocaleReady } from "../../i18n/runtime";
import { Button } from "../ui/button";
import { LazyFactoryFloor } from "./LazyFactoryFloor";
import type { FloorItem, FloorState } from "./floorState";

const fast = "deepseek-v4.1-flash";
const opus = "claude-opus-5-5";
const neon = "gemini-4-neon";

const task = (id: string, title: string, model = fast): FloorItem => ({ id, title, model });

const hero = task("t1", "Fix the flaky upload retry test");
const csv = task("t2", "Add CSV export to the usage page", opus);
const perf = task("t3", "Speed up the thread list render", neon);
const rename = task("t4", "Rename the old settings keys");
const gutter = task("t5", "Dark mode for the diff gutter");
const cron = task("t6", "Migrate the cron parser", opus);
const webhook = task("t7", "Retry failed webhook deliveries");
const docs = task("t8", "Write the pairing guide");
const lockfile = task("t9", "Bump the lockfile");
const paginate = task("t10", "Paginate the pull request list", opus);
const idleA = task("w1", "Idle worker");
const idleB = task("w2", "Idle worker");
const gripe = (id: string, title: string): FloorItem => ({ id, title });
const gripes = [
  gripe("f1", "The test runner needed a second install"),
  gripe("f2", "The brief left out the repo path"),
  gripe("f3", "The build box took six minutes to boot"),
  gripe("f4", "Lint and typecheck disagreed about one file"),
  gripe("f5", "The reviewer asked for a screenshot I could not take"),
];

const STEPS: ReadonlyArray<{ label: string; state: FloorState }> = [
  {
    label: "Start: the fix waits in the inbox",
    state: {
      queued: [hero, webhook, docs],
      working: [csv, perf, gutter, cron],
      reviewing: [rename],
      needsYou: [],
      friction: gripes.slice(0, 1),
      idle: [idleA, idleB],
      shipping: [lockfile],
    },
  },
  {
    label: "A worker picks up the fix",
    state: {
      queued: [webhook, docs],
      working: [csv, perf, gutter, cron, hero],
      reviewing: [rename],
      needsYou: [],
      friction: gripes.slice(0, 1),
      idle: [idleB],
      shipping: [lockfile],
    },
  },
  {
    label: "The fix goes to review; a worker files a complaint",
    state: {
      queued: [webhook, docs],
      working: [csv, perf, gutter, cron],
      reviewing: [rename, hero],
      needsYou: [],
      friction: gripes.slice(0, 2),
      idle: [idleB],
      shipping: [lockfile],
    },
  },
  {
    label: "Review passes and the fix ships; a question needs you",
    state: {
      queued: [webhook, docs],
      working: [csv, perf, gutter],
      reviewing: [rename],
      needsYou: [cron],
      friction: gripes.slice(0, 2),
      idle: [idleB],
      shipping: [lockfile, hero],
    },
  },
  {
    label: "Busy floor: every station in use",
    state: {
      queued: [
        webhook,
        docs,
        task("t11", "Trim the startup bundle"),
        task("t12", "Fix the tooltip flicker"),
      ],
      working: [
        csv,
        perf,
        gutter,
        task("t13", "Add retry to clone"),
        task("t14", "Sort the model picker"),
        task("t15", "Cache provider status", opus),
      ],
      reviewing: [
        rename,
        task("t16", "Fix the stale branch badge"),
        task("t17", "Drop the old flag", opus),
        task("t18", "Shorten the welcome copy"),
      ],
      needsYou: [cron, task("t19", "Post the release note?", opus)],
      friction: gripes,
      idle: [idleB, task("w3", "Idle worker")],
      shipping: [lockfile, hero, paginate],
    },
  },
];

function readStep(): number {
  const step = Number(new URLSearchParams(location.search).get("step") ?? 0);
  return Number.isInteger(step) && step >= 0 && step < STEPS.length ? step : 0;
}

function Demo() {
  const [step, setStep] = useState(readStep);
  const [dark, setDark] = useState(() => document.documentElement.classList.contains("dark"));
  const [opened, setOpened] = useState<string | null>(null);
  const current = STEPS[step]!;

  const go = (next: number) => setStep((next + STEPS.length) % STEPS.length);
  const toggleTheme = () => {
    document.documentElement.classList.toggle("dark", !dark);
    setDark(!dark);
  };

  return (
    <div className="flex min-h-dvh flex-col gap-3 bg-background p-4 text-foreground">
      <div className="flex items-center gap-2 text-sm">
        <Button size="sm" variant="outline" data-demo="prev" onClick={() => go(step - 1)}>
          Back
        </Button>
        <Button size="sm" variant="outline" data-demo="next" onClick={() => go(step + 1)}>
          Next
        </Button>
        <Button size="sm" variant="ghost" data-demo="theme" onClick={toggleTheme}>
          {dark ? "Light" : "Dark"}
        </Button>
        <span data-demo="label" className="text-muted-foreground">
          {step + 1}/{STEPS.length}: {current.label}
        </span>
        {opened ? <span className="ms-auto text-muted-foreground">Opened: {opened}</span> : null}
      </div>
      <LazyFactoryFloor
        state={current.state}
        className="mx-auto max-w-[1100px]"
        onOpenNeedsYou={() => setOpened("needs you")}
        onSelectStation={(station) => setOpened(station)}
      />
    </div>
  );
}

const root = document.getElementById("t3-factory-floor-demo");
if (root) {
  if (new URLSearchParams(location.search).get("theme") === "dark") {
    document.documentElement.classList.add("dark");
  }
  startI18n();
  void whenLocaleReady().then(() =>
    createRoot(root).render(
      <I18nProvider>
        <Demo />
      </I18nProvider>,
    ),
  );
}
