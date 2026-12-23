import { EnvironmentId, type HostResourcesSnapshot } from "@t3tools/contracts";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { createHostResourcesAtom, selectLoadBalancedEnvironment } from "./load-balancing.ts";

const NOW = Date.parse("2026-01-01T00:00:00.000Z");

describe("machines with no free capacity to offer", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: NOW });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const snapshot = (cpuUtilization: number) =>
    ({
      sampledAt: NOW,
      cpuUtilization,
      cpuCount: 8,
      availableMemoryBytes: 8_000,
      totalMemoryBytes: 16_000,
    }) as HostResourcesSnapshot;

  /** One machine whose load reads return whatever `read` says at the time. */
  const watchMachine = (read: () => AsyncResult.AsyncResult<HostResourcesSnapshot, string>) => {
    const machine = Atom.make(() => read());
    const resources = createHostResourcesAtom({ hostResources: () => machine })(
      EnvironmentId.make("studio"),
    );
    const registry = AtomRegistry.make();
    registry.mount(resources);
    return () => selectLoadBalancedEnvironment(registry.get(resources), {});
  };

  it("picks a machine that answers again after its load could not be read", () => {
    let reachable = false;
    const selection = watchMachine(() =>
      reachable ? AsyncResult.success(snapshot(0.2)) : AsyncResult.fail("timed out"),
    );
    expect(selection()).toMatchObject({ environmentId: null, failed: true });

    reachable = true;
    vi.advanceTimersByTime(5_000);
    expect(selection()).toMatchObject({ environmentId: "studio", failed: false });
  });

  it("picks a machine whose CPU frees up while the draft waits", () => {
    let cpu = 1;
    const selection = watchMachine(() => AsyncResult.success(snapshot(cpu)));
    expect(selection().environmentId).toBeNull();

    cpu = 0.2;
    vi.advanceTimersByTime(15_001);
    expect(selection().environmentId).toBe("studio");
  });
});
