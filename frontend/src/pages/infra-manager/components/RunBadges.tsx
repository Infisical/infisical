import { ReactNode } from "react";
import { GitBranchIcon, GitPullRequestIcon } from "lucide-react";

import { Badge, Spinner } from "@app/components/v3";
import {
  countRunChanges,
  getInfraRunStatusDisplay,
  isInfraRunActive,
  TInfraRun
} from "@app/hooks/api/infraManager";

export const RunStatusBadge = ({
  run
}: {
  run: Pick<TInfraRun, "status" | "resourceChanges" | "changeCounts">;
}) => {
  const { label, tone } = getInfraRunStatusDisplay(run);
  return (
    <Badge variant={tone}>
      {isInfraRunActive(run) && <Spinner className="size-3" />}
      {label}
    </Badge>
  );
};

export const ChangeSummary = ({ run }: { run: TInfraRun }) => {
  const { add, change, destroy } = countRunChanges(run);
  if (add + change + destroy === 0) return <span className="text-sm text-muted">No changes</span>;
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

const SourceLink = ({ href, children }: { href?: string; children: ReactNode }) =>
  href ? (
    <a href={href} target="_blank" rel="noopener noreferrer" className="hover:underline">
      {children}
    </a>
  ) : (
    <span>{children}</span>
  );

export const RunSourceLinks = ({ run }: { run: TInfraRun }) => {
  const links = run.links ?? {};
  return (
    <span className="flex items-center gap-1.5 text-sm text-muted">
      {run.pullRequestNumber ? (
        <>
          <GitPullRequestIcon className="size-3.5" />
          <SourceLink href={links.pullRequest}>#{run.pullRequestNumber}</SourceLink>
        </>
      ) : (
        <>
          <GitBranchIcon className="size-3.5" />
          <SourceLink href={links.branch}>{run.branch}</SourceLink>
        </>
      )}
      <span className="font-mono text-xs">
        <SourceLink href={links.commit}>{run.commitSha}</SourceLink>
      </span>
    </span>
  );
};
