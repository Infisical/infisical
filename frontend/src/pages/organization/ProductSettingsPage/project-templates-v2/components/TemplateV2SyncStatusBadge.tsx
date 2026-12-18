import { Badge } from "@app/components/v3";
import { TemplateV2SyncStatus } from "@app/helpers/projectTemplateV2";
import { TProjectTemplateV2SyncSummary } from "@app/hooks/api/projectTemplatesV2";

const STATUS_BADGES: Record<
  TemplateV2SyncStatus,
  { label: string; variant: "success" | "warning" | "info" | "danger" }
> = {
  [TemplateV2SyncStatus.UpToDate]: { label: "Up to date", variant: "success" },
  [TemplateV2SyncStatus.Behind]: { label: "Behind", variant: "warning" },
  [TemplateV2SyncStatus.Applying]: { label: "Applying", variant: "info" },
  [TemplateV2SyncStatus.Failed]: { label: "Failed", variant: "danger" }
};

export const TemplateV2SyncStatusBadge = ({ status }: { status: TemplateV2SyncStatus }) => (
  <Badge variant={STATUS_BADGES[status].variant}>{STATUS_BADGES[status].label}</Badge>
);

// One badge per status any linked project is in, most urgent first.
export const TemplateV2SyncSummaryBadges = ({
  summary
}: {
  summary: TProjectTemplateV2SyncSummary;
}) => {
  const { upToDate, behind, applying, failed } = summary;
  if (!upToDate && !behind && !applying && !failed) return <span className="text-muted">-</span>;
  if (!behind && !applying && !failed)
    return <TemplateV2SyncStatusBadge status={TemplateV2SyncStatus.UpToDate} />;

  return (
    <div className="flex flex-wrap gap-1">
      {failed > 0 && <Badge variant="danger">{failed} failed</Badge>}
      {applying > 0 && <Badge variant="info">{applying} applying</Badge>}
      {behind > 0 && <Badge variant="warning">{behind} behind</Badge>}
    </div>
  );
};
