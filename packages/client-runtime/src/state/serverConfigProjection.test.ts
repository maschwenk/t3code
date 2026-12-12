import { type ServerConfig, type ServerConfigStreamEvent } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { describe, expect, it } from "vite-plus/test";

import {
  applyServerConfigProjection,
  reuseUnchanged,
  type ServerConfigProjection,
} from "./serverConfigProjection.ts";

describe("reuseUnchanged", () => {
  const provider = (checkedAt: string, skills: ReadonlyArray<string>) => ({
    instanceId: "claude",
    checkedAt,
    models: [{ slug: "opus", name: "Opus" }],
    skills: skills.map((name) => ({ name })),
  });

  it("takes the new value when keys or lengths change", () => {
    const previous = [provider("a", ["x"])];
    const next = reuseUnchanged(previous, [provider("a", ["x", "z"])]);
    expect(next[0]!.skills).toHaveLength(2);
    expect(next[0]!.models).toBe(previous[0]!.models);
    const dropped = reuseUnchanged({ a: 1, b: 2 }, { a: 1 });
    expect(dropped).toEqual({ a: 1 });
  });
});

describe("applyServerConfigProjection provider catalogs", () => {
  const provider = (fields: Record<string, unknown>) =>
    ({
      instanceId: "claude",
      checkedAt: "a",
      models: [],
      ...fields,
    }) as unknown as ServerConfig["providers"][number];
  const projection = (providers: ServerConfig["providers"]) =>
    Option.some({
      config: { providers } as unknown as ServerConfig,
      latestEvent: {} as ServerConfigStreamEvent,
      source: "cache" as const,
    });
  const apply = (current: ReturnType<typeof projection>, event: unknown) =>
    Option.getOrThrow(applyServerConfigProjection(current, event as ServerConfigStreamEvent)).config
      .providers[0]!;

  it("keeps held slash commands and skills when the server sends a digest in their place", () => {
    const slashCommands = [{ name: "compact" }];
    const skills = [{ name: "review", path: "/skills/review", enabled: true }];
    const held = provider({
      slashCommands,
      skills,
      catalogDigest: "d1",
      loadedCatalogDigest: "d1",
    });
    const sent = (fields: Record<string, unknown>) =>
      provider({ slashCommands: [], skills: [], catalogDigest: "d1", ...fields });

    const reconnected = apply(projection([held]), {
      type: "snapshot",
      config: { providers: [sent({ checkedAt: "b" })] },
    });
    expect(reconnected).toMatchObject({ checkedAt: "b", loadedCatalogDigest: "d1" });
    expect(reconnected.slashCommands).toBe(slashCommands);
    expect(reconnected.skills).toBe(skills);

    // A changed catalog keeps the stale lists; the old marker says they need a reload.
    const { slashCommands: _c, skills: _s, ...delta } = sent({ catalogDigest: "d2" });
    const changed = apply(projection([held]), {
      type: "providerStatusDeltas",
      payload: { providers: [delta] },
    });
    expect(changed).toMatchObject({ catalogDigest: "d2", loadedCatalogDigest: "d1" });
    expect(changed.skills).toBe(skills);

    // Lists cached before digests existed carry over without a marker.
    const legacy = apply(projection([provider({ slashCommands, skills })]), {
      type: "providerStatuses",
      payload: { providers: [sent({})] },
    });
    expect(legacy.slashCommands).toBe(slashCommands);
    expect(legacy.loadedCatalogDigest).toBeUndefined();
  });
});

describe("applyServerConfigProjection thread load", () => {
  const usage = { cpuCores: 2, memoryBytes: 0, usdPerHour: 0 };
  const entry = (threadId: string, cpuCores: number) => ({
    threadId,
    ...usage,
    cpuCores,
    own: usage,
    tokens: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
    leftRunning: false,
    reasons: ["cpu"],
    children: [],
    topProcesses: [],
  });
  const loadEvent = (sampledAt: number, threads: ReadonlyArray<unknown>) => ({
    type: "threadLoadUpdated",
    payload: { sampledAt, intervalMs: 30_000, floors: usage, threads },
  });
  const snapshot = (threadLoad: boolean) => ({
    type: "snapshot",
    config: { providers: [], environment: { capabilities: { threadLoad } } },
  });
  const apply = (current: Option.Option<ServerConfigProjection>, event: unknown) =>
    applyServerConfigProjection(current, event as ServerConfigStreamEvent);
  const load = (projection: Option.Option<ServerConfigProjection>) =>
    Option.getOrThrow(projection).config.threadLoad;

  it("keeps unchanged rows, carries load across a reconnect, and drops it once nothing is over", () => {
    const first = apply(
      apply(Option.none(), snapshot(true)),
      loadEvent(1, [entry("a", 2), entry("b", 1)]),
    );
    const next = apply(first, loadEvent(2, [entry("a", 2), entry("b", 1.5)]));
    expect(load(next)?.threads[0]).toBe(load(first)?.threads[0]);
    expect(load(next)?.threads[1]?.cpuCores).toBe(1.5);

    expect(load(apply(next, snapshot(true)))).toBe(load(next));
    // A server without the event could never clear what a snapshot carried.
    expect(load(apply(next, snapshot(false)))).toBeUndefined();

    const cleared = apply(next, loadEvent(3, []));
    expect(Option.getOrThrow(cleared).config).not.toHaveProperty("threadLoad");
    expect(apply(cleared, loadEvent(4, []))).toBe(cleared);
  });
});
