import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { createSignalHandler, runShutdownSteps } from "./shutdown";

const never = () => new Promise<void>(() => {});
const logger = { error: vi.fn() };

beforeEach(() => {
  vi.useFakeTimers();
  logger.error.mockClear();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("runShutdownSteps", () => {
  test("runs the steps in order and leaves no timer behind", async () => {
    const calls: string[] = [];
    const steps = ["server", "queue", "database"].map((name) => ({
      name,
      run: async () => calls.push(name)
    }));

    expect(await runShutdownSteps({ steps, timeoutMs: 1000, logger })).toBe(0);
    expect(calls).toEqual(["server", "queue", "database"]);
    expect(logger.error).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  test.each(["server", "queue", "database"])("ends at the time limit when %s never closes", async (stuck) => {
    const steps = ["server", "queue", "database"].map((name) => ({
      name,
      run: name === stuck ? never : async () => {}
    }));
    const settled = vi.fn();
    const result = runShutdownSteps({ steps, timeoutMs: 1000, logger }).then(settled);

    await vi.advanceTimersByTimeAsync(999);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await result;

    expect(settled).toHaveBeenCalledWith(1);
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining(`Unfinished step: ${stuck}`));
  });

  test("still runs the remaining steps when one fails", async () => {
    const closeDatabase = vi.fn(async () => {});
    const error = new Error("already closed");
    const steps = [
      { name: "queue", run: () => Promise.reject(error) },
      { name: "database", run: closeDatabase }
    ];

    expect(await runShutdownSteps({ steps, timeoutMs: 1000, logger })).toBe(1);
    expect(closeDatabase).toHaveBeenCalledOnce();
    expect(logger.error).toHaveBeenCalledWith(error, "Shutdown step failed: queue");
  });

  test("does not end early when the time limit is longer than a timer can hold", async () => {
    const settled = vi.fn();
    void runShutdownSteps({ steps: [{ name: "server", run: never }], timeoutMs: 2 ** 31, logger }).then(settled);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(settled).not.toHaveBeenCalled();
  });
});

describe("createSignalHandler", () => {
  const setup = () => {
    const shutdown = vi.fn(never);
    const forceExit = vi.fn();
    return { shutdown, forceExit, onSignal: createSignalHandler({ shutdown, forceExit, logger }) };
  };

  test("a second signal exits without waiting for the shutdown", async () => {
    const { shutdown, forceExit, onSignal } = setup();

    onSignal("SIGTERM");
    await vi.advanceTimersByTimeAsync(1000);
    expect(forceExit).not.toHaveBeenCalled();
    onSignal("SIGINT");

    expect(shutdown).toHaveBeenCalledOnce();
    expect(forceExit).toHaveBeenCalledOnce();
    expect(logger.error).toHaveBeenCalledWith("Received SIGINT again during the shutdown, exiting now");
  });

  test("a Ctrl-C that npm passes on a second time does not cut the shutdown short", async () => {
    const { shutdown, forceExit, onSignal } = setup();

    onSignal("SIGINT");
    await vi.advanceTimersByTimeAsync(5);
    onSignal("SIGINT");

    expect(shutdown).toHaveBeenCalledOnce();
    expect(forceExit).not.toHaveBeenCalled();
  });
});
