import { GitBranchIcon, GitPullRequestIcon } from "lucide-react";

import { Badge, Spinner } from "@app/components/v3";
import {
  countChanges,
  INFRA_RUN_STATUS_DISPLAY,
  isInfraRunActive,
  TInfraResourceChange,
  TInfraRun
} from "@app/hooks/api/infraManager";

export const RunStatusBadge = ({ run }: { run: Pick<TInfraRun, "status"> }) => {
  const { label, tone } = INFRA_RUN_STATUS_DISPLAY[run.status];
  return (
    <Badge variant={tone}>
      {isInfraRunActive(run) && <Spinner className="size-3" />}
      {label}
    </Badge>
  );
};

export const ChangeSummary = ({ changes }: { changes: TInfraResourceChange[] }) => {
  const { add, change, destroy } = countChanges(changes);
  if (!changes.length) return <span className="text-sm text-muted">No changes</span>;
  return (
    <span className="flex items-center gap-2 font-mono text-sm" data-row-interactive>
      <span className="text-success">+{add}</span>
      <span className="text-warning">~{change}</span>
      <span className="text-danger">-{destroy}</span>
    </span>
  );
};

export const RunSource = ({ run }: { run: TInfraRun }) => (
  <span className="flex items-center gap-1.5 text-sm text-muted">
    {run.pullRequestNumber ? (
      <>
        <GitPullRequestIcon className="size-3.5" />#{run.pullRequestNumber}
      </>
    ) : (
      <>
        <GitBranchIcon className="size-3.5" />
        {run.branch}
      </>
    )}
    <span className="font-mono text-xs">{run.commitSha}</span>
  </span>
);
