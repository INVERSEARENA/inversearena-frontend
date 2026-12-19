import { BaseWorkerHarness, WorkerRegistry } from "../workerHarness";

describe("WorkerHarness & WorkerRegistry (#1937)", () => {
  it("waits for an in-flight run up to the shutdown deadline", async () => {
    let finishTask: () => void = () => undefined;
    let completed = false;

    const harness = new BaseWorkerHarness({
      name: "test-inflight",
      intervalMs: 60_000,
      task: () =>
        new Promise<void>((resolve) => {
          finishTask = () => {
            completed = true;
            resolve();
          };
        }),
    });

    const runPromise = harness.runOnce();
    expect(harness.health().inFlight).toBe(true);

    const stopPromise = harness.stop(500);
    setTimeout(() => finishTask(), 20);

    await stopPromise;
    await runPromise;

    expect(completed).toBe(true);
    expect(harness.health().inFlight).toBe(false);
    expect(harness.health().status).toBe("healthy");
  });

  it("marks a failing worker unhealthy in health() and registry.healthSummary()", async () => {
    const registry = new WorkerRegistry();
    const harness = new BaseWorkerHarness({
      name: "test-failing",
      intervalMs: 60_000,
      task: async () => {
        throw new Error("rpc timeout");
      },
    });
    registry.register(harness);

    await harness.runOnce();

    const summary = registry.healthSummary();
    expect(summary["test-failing"].status).toBe("unhealthy");
    expect(summary["test-failing"].consecutiveFailures).toBe(1);
    expect(summary["test-failing"].lastError).toContain("rpc timeout");
  });

  it("reports disabled workers without executing their task", async () => {
    const task = jest.fn().mockResolvedValue(undefined);
    const harness = new BaseWorkerHarness({
      name: "test-disabled",
      intervalMs: 60_000,
      enabled: false,
      task,
    });

    harness.start();
    await harness.runOnce();

    expect(task).not.toHaveBeenCalled();
    expect(harness.health().status).toBe("disabled");
  });
});
