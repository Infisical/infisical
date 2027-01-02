import { IacRunStatus } from "@app/domains/domains";

import { TIacCommitState } from "./iac-github-client";

// GitHub refuses a comment longer than 65,536 characters.
const MAX_COMMENT_CHARS = 60_000;
const MAX_TABLE_CHARS = 30_000;
const MAX_LISTED_RESOURCES_PER_STACK = 50;
const MAX_DESCRIPTION_CHARS = 140;

export type TIacReportedRun = {
  stackName: string;
  status: IacRunStatus;
  changes: { add: number; change: number; destroy: number } | null;
  runUrl?: string;
  plannedResources: { resources: { address: string; actions: string[] }[]; omitted: number } | null;
};

const COMMIT_STATUS: Record<IacRunStatus, { state: TIacCommitState; description: string }> = {
  [IacRunStatus.Pending]: { state: "pending", description: "Waiting for an executor" },
  [IacRunStatus.Planning]: { state: "pending", description: "Planning" },
  [IacRunStatus.NeedsConfirmation]: { state: "pending", description: "Plan finished, waiting for confirmation" },
  [IacRunStatus.Applying]: { state: "pending", description: "Applying" },
  [IacRunStatus.Applied]: { state: "success", description: "Applied" },
  [IacRunStatus.PlannedAndFinished]: { state: "success", description: "Plan finished" },
  [IacRunStatus.Errored]: { state: "failure", description: "Run failed" },
  [IacRunStatus.Discarded]: { state: "error", description: "Run discarded" },
  [IacRunStatus.Canceled]: { state: "error", description: "Run canceled" }
};

const STATUS_LABEL: Record<IacRunStatus, string> = {
  [IacRunStatus.Pending]: "Queued",
  [IacRunStatus.Planning]: "Planning",
  [IacRunStatus.NeedsConfirmation]: "Waiting for confirmation",
  [IacRunStatus.Applying]: "Applying",
  [IacRunStatus.Applied]: "Applied",
  [IacRunStatus.PlannedAndFinished]: "Planned",
  [IacRunStatus.Errored]: "Failed",
  [IacRunStatus.Discarded]: "Discarded",
  [IacRunStatus.Canceled]: "Canceled"
};

const summarize = (changes: { add: number; change: number; destroy: number }) =>
  `${changes.add} to add, ${changes.change} to change, ${changes.destroy} to destroy`;

const countOf = (runs: TIacReportedRun[], state: TIacCommitState) =>
  runs.filter((run) => COMMIT_STATUS[run.status].state === state).length;

// One status for every stack that ran the commit. It stays pending until the last stack ends, so a required check
// never passes on the stacks that happened to finish first.
export const aggregateCommitStatus = (runs: TIacReportedRun[]): { state: TIacCommitState; description: string } => {
  if (runs.length === 1) {
    const [run] = runs;
    const status = COMMIT_STATUS[run.status];
    return run.changes && status.state !== "failure"
      ? { state: status.state, description: `${status.description}: ${summarize(run.changes)}` }
      : status;
  }
  const total = runs.length;
  const pending = countOf(runs, "pending");
  if (pending > 0) return { state: "pending", description: `${total - pending} of ${total} stacks finished` };
  const failed = countOf(runs, "failure");
  if (failed > 0) return { state: "failure", description: `${failed} of ${total} stacks failed` };
  const stopped = countOf(runs, "error");
  if (stopped > 0) return { state: "error", description: `${stopped} of ${total} stacks canceled or discarded` };
  const totals = runs.reduce(
    (sum, { changes }) => ({
      add: sum.add + (changes?.add ?? 0),
      change: sum.change + (changes?.change ?? 0),
      destroy: sum.destroy + (changes?.destroy ?? 0)
    }),
    { add: 0, change: 0, destroy: 0 }
  );
  return { state: "success", description: `${total} stacks: ${summarize(totals)}`.slice(0, MAX_DESCRIPTION_CHARS) };
};

export const planCommentMarker = (projectId: string) => `<!-- infisical-iac-plan:${projectId} -->`;

const inline = (text: string) => text.replace(/[`|\r\n]/g, " ");

// The prefixes GitHub's diff highlighting colors: green, red and orange.
const resourceLine = ({ address, actions }: { address: string; actions: string[] }) => {
  const name = inline(address);
  const isCreated = actions.includes("create");
  const isDeleted = actions.includes("delete");
  if (isCreated && isDeleted) return `-/+ ${name} (replace)`;
  if (isCreated) return `+ ${name}`;
  if (isDeleted) return `- ${name}`;
  if (actions.includes("update")) return `! ${name}`;
  if (actions.includes("forget")) return `# ${name} (removed from state)`;
  return `# ${name} (moved or imported)`;
};

const resourceDetails = (run: TIacReportedRun) => {
  if (!run.plannedResources || run.plannedResources.resources.length === 0) return null;
  const { resources, omitted } = run.plannedResources;
  const listed = resources.slice(0, MAX_LISTED_RESOURCES_PER_STACK);
  const unlisted = resources.length - listed.length + omitted;
  const total = resources.length + omitted;
  const more = unlisted > 0 ? `\nand ${unlisted} more${run.runUrl ? ` in [the run](${run.runUrl})` : ""}\n` : "";
  return [
    `<details><summary><code>${inline(run.stackName)}</code>: ${total} ${total === 1 ? "resource" : "resources"}</summary>`,
    "",
    "```diff",
    ...listed.map(resourceLine),
    "```",
    `${more}</details>`
  ].join("\n");
};

const TERMINAL_STATES: TIacCommitState[] = ["success", "failure", "error"];

const stackRow = (run: TIacReportedRun) => {
  const count = (value: number | undefined) => (value === undefined ? "" : String(value));
  const isTerminal = TERMINAL_STATES.includes(COMMIT_STATUS[run.status].state);
  const links = run.runUrl
    ? [`[View run](${run.runUrl})`, ...(isTerminal ? [`[Plan again](${run.runUrl}?planAgain=true)`] : [])].join(" · ")
    : "";
  const hasNoChanges =
    run.status === IacRunStatus.PlannedAndFinished &&
    run.changes !== null &&
    run.changes.add + run.changes.change + run.changes.destroy === 0;
  return `| \`${inline(run.stackName)}\` | ${hasNoChanges ? "No changes" : STATUS_LABEL[run.status]} | ${count(run.changes?.add)} | ${count(run.changes?.change)} | ${count(run.changes?.destroy)} | ${links} |`;
};

// Only which resources change and how. Values stay in Infisical, where reading a run takes a permission; the comment
// is read by everyone who can read the repository.
export const renderPlanComment = ({
  projectId,
  commitSha,
  runs
}: {
  projectId: string;
  commitSha: string;
  runs: TIacReportedRun[];
}) => {
  // GitHub turns a full commit SHA into a link to the commit.
  if (runs.length === 0) {
    return [
      planCommentMarker(projectId),
      "### Infisical plan",
      "",
      "No stack watches a path this pull request changes, so nothing was planned.",
      "",
      `<sub>Commit ${commitSha}.</sub>`
    ].join("\n");
  }
  const sorted = runs.toSorted((a, b) => a.stackName.localeCompare(b.stackName));
  const rows: string[] = [];
  let tableChars = 0;
  for (const run of sorted) {
    const row = stackRow(run);
    if (tableChars + row.length > MAX_TABLE_CHARS) break;
    rows.push(row);
    tableChars += row.length;
  }
  const unlistedStacks = sorted.length - rows.length;
  const head = [
    planCommentMarker(projectId),
    "### Infisical plan",
    "",
    "| Stack | Status | Add | Change | Destroy | |",
    "|---|---|--:|--:|--:|---|",
    ...rows,
    ...(unlistedStacks > 0 ? ["", `and ${unlistedStacks} more stacks in Infisical`] : [])
  ].join("\n");
  const footer = `<sub>Last planned commit ${commitSha}. Values, logs and errors are in Infisical.</sub>`;

  let details = "";
  for (const run of sorted.slice(0, rows.length)) {
    const section = resourceDetails(run);
    if (section && head.length + details.length + section.length + footer.length < MAX_COMMENT_CHARS) {
      details += `\n\n${section}`;
    }
  }
  return `${head}${details}\n\n${footer}`;
};
