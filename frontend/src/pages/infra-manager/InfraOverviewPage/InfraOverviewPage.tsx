import { Link } from "@tanstack/react-router";
import { LayoutDashboardIcon, LockIcon } from "lucide-react";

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
import { useOrganization } from "@app/context";
import { APP_CONNECTION_MAP } from "@app/helpers/appConnections";
import { AppConnection } from "@app/hooks/api/appConnections/enums";
import {
  formatInfraRelativeTime,
  getInfraEngineLabel,
  getInfraSetupSteps,
  INFRA_TRIGGER_MODE_DISPLAY,
  INFRA_VCS_PROVIDER_LABELS,
  InfraRunStatus,
  InfraStateBackendType,
  useInfraProject
} from "@app/hooks/api/infraManager";
import { ProjectType } from "@app/hooks/api/projects/types";

import { InfraLoadError } from "../components/InfraLoadError";
import { InfraSetupChecklist } from "../components/InfraSetupChecklist";
import { RunsTable } from "../components/RunsTable";
import { StackNav } from "../components/StackNav";
import { StartRunButton } from "../components/StartRunButton";
import { useInfraStackRef } from "../components/useInfraScope";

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
  const stack = useInfraStackRef();
  const { projectId, stackId } = stack;
  const { currentOrg } = useOrganization();
  const infraProject = useInfraProject(projectId, stackId);
  const { runs, resources, settings, variables, loadError } = infraProject;
  // A run holds the lock while it works, and the run itself is already on this page.
  const manualLock = settings.lock?.heldBy === "run" ? null : settings.lock;
  const setupSteps = getInfraSetupSteps(infraProject);
  // A project with nothing run yet has only zeros to show.
  const isUnused = Boolean(setupSteps) && runs.length === 0 && resources.length === 0;
  const hasChecklistStartRun = Boolean(setupSteps) && runs.length === 0;
  const params = { orgId: currentOrg.id, projectId, stackId };
  const pending = runs.filter((run) => run.status === InfraRunStatus.NeedsConfirmation);
  const applied = runs.filter((run) => run.status === InfraRunStatus.Applied);
  const lastApplied = applied[0];
  const { vcs, stateBackend, executor } = settings;

  return (
    <div className="mx-auto mb-6 flex w-full max-w-8xl flex-col gap-5">
      <PageTitle title="Overview" />
      <StackNav />{" "}
      <PageHeader
        scope={ProjectType.InfraManager}
        icon={LayoutDashboardIcon}
        title={infraProject.stack?.name ?? "Stack"}
        description={
          infraProject.stack?.description || "Runs, state and configuration for this stack."
        }
      >
        {!hasChecklistStartRun && (
          <StartRunButton variant={pending.length ? "outline" : "project"} />
        )}
      </PageHeader>
      <InfraLoadError message={loadError} />
      {manualLock && (
        <Alert variant="warning">
          <LockIcon />
          <AlertTitle>State is locked by {manualLock.lockedBy}</AlertTitle>
          <AlertDescription>
            <p>
              {manualLock.reason || "No reason given."} Runs can&apos;t start until it is unlocked.
            </p>
            <AlertAction>
              <Button variant="outline" size="sm" asChild>
                <Link
                  to="/organizations/$orgId/projects/infra-management/$projectId/stacks/$stackId/state"
                  params={params}
                >
                  View State
                </Link>
              </Button>
            </AlertAction>
          </AlertDescription>
        </Alert>
      )}
      {setupSteps && <InfraSetupChecklist steps={setupSteps} />}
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
                  to="/organizations/$orgId/projects/infra-management/$projectId/stacks/$stackId/runs/$runId"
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
      {!isUnused && (
        <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
          <Stat
            label="Resources"
            value={infraProject.resourceCount ?? resources.length}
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
      )}
      <Card>
        <CardHeader>
          <CardTitle>Configuration</CardTitle>
          <CardDescription>How and where this stack runs.</CardDescription>
          <CardAction>
            <Button variant="outline" asChild>
              <Link
                to="/organizations/$orgId/projects/infra-management/$projectId/stacks/$stackId/settings"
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
              <DetailValue>{settings.branch || vcs?.branch || "-"}</DetailValue>
            </Detail>
            <Detail>
              <DetailLabel>Run Trigger</DetailLabel>
              <DetailValue>
                {vcs ? INFRA_TRIGGER_MODE_DISPLAY[settings.triggerMode].label : "Manual only"}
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
      {!isUnused && (
        <Card>
          <CardHeader>
            <CardTitle>Recent Runs</CardTitle>
            <CardAction>
              <Button variant="outline" asChild>
                <Link
                  to="/organizations/$orgId/projects/infra-management/$projectId/stacks/$stackId/runs"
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
                    Start a run to plan this stack&apos;s infrastructure.
                  </EmptyDescription>
                </EmptyHeader>
              </Empty>
            </CardContent>
          )}
        </Card>
      )}
    </div>
  );
};
