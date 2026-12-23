import { stripAnsi } from "./ansi";
import { InfraChangeAction, InfraRunStatus, type TInfraRun } from "./types";

export enum InfraApplyStatus {
  Applied = "applied",
  Failed = "failed",
  NotApplied = "not-applied",
  // The log that would say is not all here.
  Unknown = "unknown",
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
// `address (local-exec): ` starts each line a provisioner's command printed, which can itself look like progress.
const PROVISIONER_OUTPUT = / \([\w-]+\): /;
const QUOTED = /"(?:[^"\\]|\\.)*"/g;

const FINISHING_STEP: Record<InfraChangeAction, string> = {
  [InfraChangeAction.Create]: "Creation complete",
  [InfraChangeAction.Update]: "Modifications complete",
  [InfraChangeAction.Delete]: "Destruction complete",
  // Whichever order a replacement runs in, it is done once both halves are.
  [InfraChangeAction.Replace]: "Creation complete"
};

const knownAddress = (logged: string, addresses: Set<string>) => {
  let address = logged;
  while (!addresses.has(address) && address.includes(" "))
    address = address.slice(address.indexOf(" ") + 1);
  return address;
};

const readApplyLog = (log: string, addresses: Set<string>) => {
  const steps = new Map<string, Set<string>>();
  const errors = new Map<string, string[]>();
  let block: string[] | null = null;
  stripAnsi(log)
    .split("\n")
    .forEach((line) => {
      // A wrapper such as Terragrunt puts its own prefix before each line the engine prints. What a provisioner's
      // command printed is not the engine's, even where it looks like its progress or its error block.
      const isEngines = (prefix: string) =>
        !PROVISIONER_OUTPUT.test(`${prefix.replace(QUOTED, "")} `);
      const edge = block ? line.indexOf("│") : -1;
      if (block && edge >= 0) {
        if (isEngines(line.slice(0, edge))) block.push(line.slice(edge + 1).replace(/^ /, ""));
        return;
      }
      const end = line.trimEnd();
      if (end.endsWith("╷") || end.endsWith("╵")) {
        if (!isEngines(end.slice(0, -1))) return;
        if (end.endsWith("╷")) block = [];
        else if (block) {
          const address = block.map((entry) => ERROR_ADDRESS.exec(entry)?.[1]).find(Boolean);
          const text = block.join("\n").trim();
          if (address && text.startsWith("Error:"))
            errors.set(address, [...(errors.get(address) ?? []), text]);
          block = null;
        }
        return;
      }
      // Progress can land between the lines of an error block when the two are written to different streams.
      const progress = PROGRESS.exec(line);
      if (progress && isEngines(progress[1])) {
        const address = knownAddress(progress[1], addresses);
        const seen = steps.get(address) ?? new Set<string>();
        seen.add(progress[2]);
        steps.set(address, seen);
      } else if (block && !progress) block.push(line);
    });
  return { steps, errors };
};

/**
 * What the apply did to each planned change, by address, read from the engine's apply log. Null when the run never
 * reached its apply.
 */
export const getInfraApplyResults = (
  run: Pick<TInfraRun, "status" | "applyLog" | "isLogComplete" | "resourceChanges">
): Map<string, TInfraApplyResult> | null => {
  const isApplying = run.status === InfraRunStatus.Applying;
  if (!run.applyLog && !isApplying) return null;
  const { steps, errors } = readApplyLog(
    run.applyLog ?? "",
    new Set(run.resourceChanges.map(({ address }) => address))
  );
  const isApplied = run.status === InfraRunStatus.Applied;

  return new Map(
    run.resourceChanges.map((change): [string, TInfraApplyResult] => {
      const error = errors.get(change.address);
      if (error)
        return [change.address, { status: InfraApplyStatus.Failed, error: error.join("\n\n") }];
      const seen = steps.get(change.address);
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
      // Lines still loading cannot show that a change never ran.
      if (run.isLogComplete === false)
        return [change.address, { status: InfraApplyStatus.Unknown }];
      return [change.address, { status: InfraApplyStatus.NotApplied }];
    })
  );
};
