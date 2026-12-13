import { Link } from "@tanstack/react-router";
import { LayoutDashboardIcon, LockIcon, TriangleAlertIcon } from "lucide-react";

import { PageTitle } from "@app/components/PageTitle";
import {
  Alert,
  AlertAction,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Detail,
  DetailGroup,
  DetailLabel,
  DetailValue,
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
  PageHeader,
  ProviderIcon
} from "@app/components/v3";
import { useOrganization, useProject } from "@app/context";
import { APP_CONNECTION_MAP } from "@app/helpers/appConnections";
import { AppConnection } from "@app/hooks/api/appConnections/enums";
import {
  formatInfraRelativeTime,
  getInfraEngineLabel,
  INFRA_TRIGGER_MODE_DISPLAY,
  INFRA_VCS_PROVIDER_LABELS,
  InfraRunStatus,
  InfraStateBackendType,
  useInfraWorkspace
} from "@app/hooks/api/infraManager";
import { ProjectType } from "@app/hooks/api/projects/types";

import { InfraLoadError } from "../components/InfraLoadError";
import { RunsTable } from "../components/RunsTable";
import { StartRunButton } from "../components/StartRunButton";

const Stat = ({ label, value, hint }: { label: string; value: React.ReactNode; hint?: string }) => (
  <Card>
    <CardContent className="flex flex-col gap-1">
      <span className="text-xs text-muted">{label}</span>
      <span className="text-2xl font-medium">{value}</span>
      {hint && <span className="text-xs text-muted">{hint}</span>}
    </CardContent>
  </Card>
);

export const InfraOverviewPage = () => {
  const { projectId, currentProject } = useProject();
  const { currentOrg } = useOrganization();
  const { runs, resources, settings, variables, loadError } = useInfraWorkspace(projectId);
  const params = { orgId: currentOrg.id, projectId };
  const pending = runs.filter((run) => run.status === InfraRunStatus.NeedsConfirmation);
  const applied = runs.filter((run) => run.status === InfraRunStatus.Applied);
  const lastApplied = applied[0];
  const { vcs, stateBackend, executor } = settings;

  return (
    <div className="mx-auto mb-6 flex w-full max-w-8xl flex-col gap-5">
      <PageTitle title="Overview" />
      <PageHeader
        scope={ProjectType.InfraManager}
        icon={LayoutDashboardIcon}
        title={currentProject.name}
        description={
          currentProject.description || "Runs, state and configuration for this infrastructure."
        }
      >
        <StartRunButton variant={pending.length ? "outline" : "project"} />
      </PageHeader>
      <InfraLoadError message={loadError} />

      {settings.lock && (
        <Alert variant="warning">
          <LockIcon />
          <AlertTitle>State is locked by {settings.lock.lockedBy}</AlertTitle>
          <AlertDescription>
            <p>
              {settings.lock.reason || "No reason given."} Runs can&apos;t start until it is
              unlocked.
            </p>
            <AlertAction>
              <Button variant="outline" size="sm" asChild>
                <Link
                  to="/organizations/$orgId/projects/infra-management/$projectId/state"
                  params={params}
                >
                  View State
                </Link>
              </Button>
            </AlertAction>
          </AlertDescription>
        </Alert>
      )}
      {!executor && (
        <Alert variant="warning">
          <TriangleAlertIcon />
          <AlertTitle>No gateway selected</AlertTitle>
          <AlertDescription>
            <p>Runs execute on a gateway in your network. Choose one before starting a run.</p>
            <AlertAction>
              <Button variant="outline" size="sm" asChild>
                <Link
                  to="/organizations/$orgId/projects/infra-management/$projectId/settings"
                  params={params}
                >
                  Open Settings
                </Link>
              </Button>
            </AlertAction>
          </AlertDescription>
        </Alert>
      )}
      {pending.length > 0 && (
        <Card>
          <CardHeader>
            <CardTitle>Awaiting Confirmation</CardTitle>
            <CardDescription>
              Review the plan, then confirm to apply it or discard it.
            </CardDescription>
            <CardAction>
              <Button variant="project" asChild>
                <Link
                  to="/organizations/$orgId/projects/infra-management/$projectId/runs/$runId"
                  params={{ ...params, runId: pending[0].id }}
                >
                  Review Plan
                </Link>
              </Button>
            </CardAction>
          </CardHeader>
          <RunsTable runs={pending} />
        </Card>
      )}

      <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        <Stat
          label="Resources"
          value={resources.length}
          hint={`${new Set(resources.map((resource) => resource.module)).size} modules`}
        />
        <Stat
          label="Last Applied"
          value={lastApplied ? formatInfraRelativeTime(lastApplied.createdAt) : "-"}
          hint={lastApplied ? lastApplied.message : "Nothing applied yet"}
        />
        <Stat label="Runs" value={runs.length} hint={`${applied.length} applied`} />
        <Stat
          label="Variables"
          value={variables.length}
          hint={`${variables.filter((variable) => variable.sensitive).length} sensitive`}
        />
      </div>

      <Card>
        <CardHeader>
          <CardTitle>Configuration</CardTitle>
          <CardDescription>How and where this project runs.</CardDescription>
          <CardAction>
            <Button variant="outline" asChild>
              <Link
                to="/organizations/$orgId/projects/infra-management/$projectId/settings"
                params={params}
              >
                Edit Settings
              </Link>
            </Button>
          </CardAction>
        </CardHeader>
        <CardContent>
          <DetailGroup className="grid grid-cols-2 gap-x-8 gap-y-4 lg:grid-cols-4">
            <Detail>
              <DetailLabel>Repository</DetailLabel>
              <DetailValue>
                {vcs ? (
                  <span className="flex items-center gap-1.5">
                    <ProviderIcon
                      alt=""
                      icon={APP_CONNECTION_MAP[AppConnection.GitHubIac].image}
                      className="w-4 shrink-0"
                    />
                    {`${INFRA_VCS_PROVIDER_LABELS[vcs.provider]} · ${vcs.repository}`}
                  </span>
                ) : (
                  "Not connected"
                )}
              </DetailValue>
            </Detail>
            <Detail>
              <DetailLabel>Branch</DetailLabel>
              <DetailValue>{vcs?.branch ?? "-"}</DetailValue>
            </Detail>
            <Detail>
              <DetailLabel>Run Trigger</DetailLabel>
              <DetailValue>
                {vcs ? INFRA_TRIGGER_MODE_DISPLAY[vcs.triggerMode].label : "Manual only"}
              </DetailValue>
            </Detail>
            <Detail>
              <DetailLabel>Apply</DetailLabel>
              <DetailValue>
                <Badge variant={settings.autoApply ? "success" : "neutral"}>
                  {settings.autoApply ? "Automatic" : "Manual confirmation"}
                </Badge>
              </DetailValue>
            </Detail>
            <Detail>
              <DetailLabel>Engine</DetailLabel>
              <DetailValue>{getInfraEngineLabel(settings)}</DetailValue>
            </Detail>
            <Detail>
              <DetailLabel>Runs On</DetailLabel>
              <DetailValue>{executor?.name ?? "No gateway selected"}</DetailValue>
            </Detail>
            <Detail>
              <DetailLabel>Working Directory</DetailLabel>
              <DetailValue>{settings.workingDirectory || "Repository root"}</DetailValue>
            </Detail>
            <Detail>
              <DetailLabel>State Storage</DetailLabel>
              <DetailValue>
                {stateBackend.type === InfraStateBackendType.S3
                  ? `S3 · ${stateBackend.bucket}`
                  : "Infisical"}
              </DetailValue>
            </Detail>
          </DetailGroup>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Recent Runs</CardTitle>
          <CardAction>
            <Button variant="outline" asChild>
              <Link
                to="/organizations/$orgId/projects/infra-management/$projectId/runs"
                params={params}
              >
                View All
              </Link>
            </Button>
          </CardAction>
        </CardHeader>
        {runs.length ? (
          <RunsTable runs={runs.slice(0, 5)} />
        ) : (
          <CardContent>
            <Empty className="border">
              <EmptyHeader>
                <EmptyTitle>No runs yet</EmptyTitle>
                <EmptyDescription>
                  Choose a gateway and connect a repository in Settings, then start a run.
                </EmptyDescription>
              </EmptyHeader>
            </Empty>
          </CardContent>
        )}
      </Card>
    </div>
  );
};
