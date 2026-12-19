import { stripAnsi } from "./ansi";
import { InfraChangeAction, InfraRunStatus, type TInfraRun } from "./types";

export enum InfraApplyStatus {
  Applied = "applied",
  Failed = "failed",
  NotApplied = "not-applied",
  Applying = "applying",
  Waiting = "waiting"
}

export type TInfraApplyResult = {
  status: InfraApplyStatus;
  // The engine's error for this resource, as it printed it.
  error?: string;
};

const PROGRESS =
  /^(.+?)(?: \(deposed object \w+\))?: (Creating\.\.\.|Modifying\.\.\.|Destroying\.\.\.|Creation complete|Modifications complete|Destruction complete)/;
const ERROR_ADDRESS = /^\s*with (.+?),?\s*$/;

const FINISHING_STEP: Record<InfraChangeAction, string> = {
  [InfraChangeAction.Create]: "Creation complete",
  [InfraChangeAction.Update]: "Modifications complete",
  [InfraChangeAction.Delete]: "Destruction complete",
  // Whichever order a replacement runs in, it is done once both halves are.
  [InfraChangeAction.Replace]: "Creation complete"
};

const readApplyLog = (log: string) => {
  const steps = new Map<string, Set<string>>();
  const errors = new Map<string, string[]>();
  let block: string[] | null = null;
  stripAnsi(log)
    .split("\n")
    .forEach((line) => {
      if (line.startsWith("╷")) block = [];
      else if (line.startsWith("╵")) {
        const address = block?.map((entry) => ERROR_ADDRESS.exec(entry)?.[1]).find(Boolean);
        const text = block?.join("\n").trim();
        if (address && text?.startsWith("Error:"))
          errors.set(address, [...(errors.get(address) ?? []), text]);
        block = null;
      } else if (block) block.push(line.replace(/^│ ?/, ""));
      else {
        const progress = PROGRESS.exec(line);
        if (progress) {
          const seen = steps.get(progress[1]) ?? new Set<string>();
          seen.add(progress[2]);
          steps.set(progress[1], seen);
        }
      }
    });
  return { steps, errors };
};

// A wrapper such as Terragrunt puts its own prefix before each line the engine prints.
const stepsOf = (steps: Map<string, Set<string>>, address: string) => {
  const logged = [...steps].filter(([key]) => key === address || key.endsWith(` ${address}`));
  return logged.length ? new Set(logged.flatMap(([, seen]) => [...seen])) : undefined;
};

/**
 * What the apply did to each planned change, by address, read from the engine's apply log. Null when the run never
 * reached its apply.
 */
export const getInfraApplyResults = (
  run: Pick<TInfraRun, "status" | "applyLog" | "resourceChanges">
): Map<string, TInfraApplyResult> | null => {
  const isApplying = run.status === InfraRunStatus.Applying;
  if (!run.applyLog && !isApplying) return null;
  const { steps, errors } = readApplyLog(run.applyLog ?? "");
  const isApplied = run.status === InfraRunStatus.Applied;

  return new Map(
    run.resourceChanges.map((change): [string, TInfraApplyResult] => {
      const error = errors.get(change.address);
      if (error)
        return [change.address, { status: InfraApplyStatus.Failed, error: error.join("\n\n") }];
      const seen = stepsOf(steps, change.address);
      let isDone = Boolean(seen?.has(FINISHING_STEP[change.action]));
      if (change.action === InfraChangeAction.Replace)
        isDone = isDone && Boolean(seen?.has("Destruction complete"));
      // An output, a move or an import prints no line of its own: it is written when the apply succeeds.
      if (isDone || isApplied) return [change.address, { status: InfraApplyStatus.Applied }];
      if (isApplying)
        return [
          change.address,
          { status: seen ? InfraApplyStatus.Applying : InfraApplyStatus.Waiting }
        ];
      return [change.address, { status: InfraApplyStatus.NotApplied }];
    })
  );
};
