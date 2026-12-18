import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import { makeHost } from "./pullRequestHost.testkit.ts";

it.effect("reads the factory's pull request from its host each time it changes state", () =>
  Effect.gen(function* () {
    const { host, status } = yield* makeHost;
    const url = "https://github.com/acme/web/pull/7";

    const open = yield* status(url);
    expect(open).toMatchObject({
      state: "open",
      ownRepository: true,
      headBranch: "factory/export",
      headSha: "1111111",
      checks: "passing",
      mergeCommitSha: null,
    });

    // Merged on the host: the next read says so at once, without waiting out any cache.
    host.state = "merged";
    expect((yield* status(url)).state).toBe("merged");
    // The merge commit comes from a read that saw the merge.
    yield* TestClock.adjust("2 minutes");
    expect(yield* status(url)).toMatchObject({ state: "merged", mergeCommitSha: "abcdef1234" });

    host.state = "closed";
    expect((yield* status(url)).state).toBe("closed");
  }),
);

it.effect("never reads a pull request outside the project's repository", () =>
  Effect.gen(function* () {
    const { host, status } = yield* makeHost;
    const foreign = yield* status("https://github.com/someone/else/pull/7");
    expect(foreign.ownRepository).toBe(false);
    expect(host.reads).toEqual([]);
  }),
);
