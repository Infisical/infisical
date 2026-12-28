import { DataTable, type DataTableColumn } from "@infisical/cipher/ui/data-table";
import { Inline } from "@infisical/cipher/ui/layout";
import { RowLink } from "@infisical/cipher/ui/row-link";
import { Meta } from "@infisical/cipher/ui/text";

import {
  formatInfraDuration,
  formatInfraRelativeTime,
  INFRA_RUN_TRIGGER_LABELS,
  type TInfraRun
} from "@app/hooks/api/infraManager";

import { useGo } from "../../links";
import { ChangeSummary, stackHref, RunKindBadge, RunStatusBadge } from "./shared";

const runBadges = (run: TInfraRun) => <RunKindBadge run={run} />;

const runSource = (run: TInfraRun) => (
  <Meta mono>
    {`${run.branch} at ${run.commitSha}${run.pullRequestNumber ? `, pull request #${run.pullRequestNumber}` : ""}`}
  </Meta>
);

export const RunsTable = ({
  orgId,
  projectId,
  stackId,
  runs,
  empty
}: {
  orgId: string;
  projectId: string;
  stackId: string;
  runs: TInfraRun[];
  empty?: React.ReactNode;
}) => {
  const go = useGo();
  const columns: DataTableColumn<TInfraRun>[] = [
    {
      id: "message",
      header: "Run",
      primary: true,
      grow: true,
      minWidth: 280,
      text: (run) => run.message,
      badges: runBadges,
      secondary: runSource,
      render: (run) => (
        <RowLink link={go.link(stackHref(orgId, projectId, stackId, `/runs/${run.id}`))}>
          {run.message}
        </RowLink>
      )
    },
    { id: "status", header: "Status", width: 200, render: (run) => <RunStatusBadge run={run} /> },
    {
      id: "changes",
      header: "Changes",
      width: 160,
      render: (run) => <ChangeSummary run={run} />
    },
    {
      id: "trigger",
      header: "Trigger",
      width: 200,
      text: (run) => INFRA_RUN_TRIGGER_LABELS[run.trigger],
      secondary: (run) => run.createdBy
    },
    {
      id: "duration",
      header: "Duration",
      width: 112,
      text: (run) => formatInfraDuration(run.durationSeconds)
    },
    {
      id: "created",
      header: "Started",
      width: 120,
      align: "end",
      render: (run) => <Inline justify="end">{formatInfraRelativeTime(run.createdAt)}</Inline>
    }
  ];
  return (
    <DataTable
      label="Runs"
      rows={runs}
      columns={columns}
      getRowId={(run) => run.id}
      rowLabel={(run) => run.message}
      stackBelow={720}
      empty={empty}
    />
  );
};
