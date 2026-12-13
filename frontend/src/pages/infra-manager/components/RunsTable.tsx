import {
  RowLink,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow
} from "@app/components/v3";
import { useOrganization, useProject } from "@app/context";
import {
  formatInfraRelativeTime,
  INFRA_RUN_KIND_LABELS,
  INFRA_RUN_TRIGGER_LABELS,
  TInfraRun
} from "@app/hooks/api/infraManager";

import { ChangeSummary, RunSource, RunStatusBadge } from "./RunBadges";

export const RunsTable = ({ runs }: { runs: TInfraRun[] }) => {
  const { projectId } = useProject();
  const { currentOrg } = useOrganization();

  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead isTruncatable className="w-2/5">
            Run
          </TableHead>
          <TableHead>Status</TableHead>
          <TableHead>Type</TableHead>
          <TableHead>Changes</TableHead>
          <TableHead>Trigger</TableHead>
          <TableHead>Started</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {runs.map((run) => (
          <TableRow key={run.id} linked>
            <TableCell isTruncatable>
              <RowLink
                to="/organizations/$orgId/projects/infra-management/$projectId/runs/$runId"
                params={{ orgId: currentOrg.id, projectId, runId: run.id }}
                className="flex flex-col gap-0.5"
              >
                <span className="truncate" title={run.message}>
                  {run.message}
                </span>
                <RunSource run={run} />
              </RowLink>
            </TableCell>
            <TableCell>
              <RunStatusBadge run={run} />
            </TableCell>
            <TableCell>{INFRA_RUN_KIND_LABELS[run.kind]}</TableCell>
            <TableCell>
              <ChangeSummary changes={run.resourceChanges} />
            </TableCell>
            <TableCell>
              <span className="flex flex-col text-sm">
                {INFRA_RUN_TRIGGER_LABELS[run.trigger]}
                <span className="text-xs text-muted">{run.createdBy}</span>
              </span>
            </TableCell>
            <TableCell className="text-sm text-muted">
              {formatInfraRelativeTime(run.createdAt)}
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
};
