import { CustomLogger } from "@app/lib/logger/logger";

// setTimeout fires immediately for a longer delay
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;

export type TShutdownStep = { name: string; run: () => Promise<unknown> };

/**
 * Runs the steps in order and resolves with the exit code. A step that waits for a dependency that stopped
 * answering never settles, so the time limit covers all steps together, whichever one is stuck.
 */
export const runShutdownSteps = async ({
  steps,
  timeoutMs,
  logger
}: {
  steps: TShutdownStep[];
  timeoutMs: number;
  logger: Pick<CustomLogger, "error">;
}): Promise<0 | 1> => {
  let currentStep = "";
  let timer: NodeJS.Timeout | undefined;

  const timedOut = new Promise<1>((resolve) => {
    timer = setTimeout(
      () => {
        logger.error(`Shutdown did not finish within ${timeoutMs}ms, exiting anyway. Unfinished step: ${currentStep}`);
        resolve(1);
      },
      Math.min(timeoutMs, MAX_TIMER_DELAY_MS)
    );
  });

  const runAll = async () => {
    let exitCode: 0 | 1 = 0;
    for (const step of steps) {
      currentStep = step.name;
      try {
        // eslint-disable-next-line no-await-in-loop
        await step.run();
      } catch (error) {
        logger.error(error, `Shutdown step failed: ${step.name}`);
        exitCode = 1;
      }
    }
    return exitCode;
  };

  try {
    return await Promise.race([runAll(), timedOut]);
  } finally {
    clearTimeout(timer);
  }
};

// npm and "tsx watch" pass a Ctrl-C on to a process that the terminal has already signalled, so one key press arrives
// twice within a few milliseconds
const DUPLICATE_SIGNAL_WINDOW_MS = 1000;

/**
 * The first signal starts the shutdown. A later one means that somebody does not want to wait for it any longer.
 */
export const createSignalHandler = ({
  shutdown,
  forceExit,
  logger
}: {
  shutdown: () => Promise<void>;
  forceExit: () => void;
  logger: Pick<CustomLogger, "error">;
}) => {
  let startedAt: number | undefined;

  return (signal: NodeJS.Signals) => {
    if (startedAt === undefined) {
      startedAt = performance.now();
      void shutdown();
      return;
    }
    if (performance.now() - startedAt < DUPLICATE_SIGNAL_WINDOW_MS) return;

    logger.error(`Received ${signal} again during the shutdown, exiting now`);
    forceExit();
  };
};
