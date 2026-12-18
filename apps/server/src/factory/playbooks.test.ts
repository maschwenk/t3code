import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { type FactoryPlaybookName, loadPlaybook } from "./playbooks.ts";

const NAMES: ReadonlyArray<FactoryPlaybookName> = [
  "bug_fix",
  "feature",
  "perf",
  "refactor",
  "other",
  "lead",
  "reviewer",
];

describe("loadPlaybook", () => {
  it.effect("reads the configured folder first and falls back to the built-in playbook", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const folder = yield* fs.makeTempDirectoryScoped({ prefix: "t3-factory-playbooks-" });
      yield* fs.writeFileString(`${folder}/bug_fix.md`, "# My bug fix\n1. Reproduce it.\n");
      // An empty file counts as missing, so a half-written playbook never blanks a worker's steps.
      yield* fs.writeFileString(`${folder}/feature.md`, "  \n");

      const mine = yield* loadPlaybook("bug_fix", folder);
      expect([mine.source, mine.text]).toEqual(["folder", "# My bug fix\n1. Reproduce it.\n"]);
      expect((yield* loadPlaybook("feature", folder)).source).toBe("built_in");
      expect((yield* loadPlaybook("perf", folder)).source).toBe("built_in");
      expect((yield* loadPlaybook("perf", "")).source).toBe("built_in");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("ships a short built-in playbook for every kind and role that names its tools", () =>
    Effect.gen(function* () {
      const tools: Record<FactoryPlaybookName, ReadonlyArray<string>> = {
        bug_fix: ["factory_submit", "factory_ask"],
        feature: ["factory_submit", "factory_ask"],
        perf: ["factory_submit", "factory_ask"],
        refactor: ["factory_submit", "factory_ask"],
        other: ["factory_submit", "reportPath"],
        lead: ["factory_propose_tasks", "factory_escalate", "factory_set_task_state", "mergeSha"],
        reviewer: ["factory_verdict", "inconclusive", "Merged as"],
      };
      for (const name of NAMES) {
        const { text, source } = yield* loadPlaybook(name, "");
        expect(source).toBe("built_in");
        // It rides in a worker's first message, so it stays small.
        expect(new TextEncoder().encode(text).length).toBeLessThan(4096);
        for (const tool of tools[name]) expect(text).toContain(tool);
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
