import { useState } from "react";
import { Alert } from "@infisical/cipher/ui/alert";
import { Button } from "@infisical/cipher/ui/button";
import { Card } from "@infisical/cipher/ui/card";
import { EmptyState } from "@infisical/cipher/ui/empty";
import { Grid, Stack } from "@infisical/cipher/ui/layout";
import { DataList } from "@infisical/cipher/ui/list";
import { PageHeader } from "@infisical/cipher/ui/page-header";
import { StatCard, StatGroup } from "@infisical/cipher/ui/stat-card";
import { EmptyValue } from "@infisical/cipher/ui/text";
import { TooltipProvider } from "@infisical/cipher/ui/tooltip";
import { Link, useParams } from "@tanstack/react-router";

import { PageTitle } from "@app/components/PageTitle";
import { AppConnection } from "@app/hooks/api/appConnections/enums";
import {
  formatInfraRelativeTime,
  getInfraEngineLabel,
  getInfraSetupSteps,
  getInfraStartRunSetupBlocker,
  INFRA_TRIGGER_MODE_DISPLAY,
  InfraRunStatus,
  InfraStateBackendType
} from "@app/hooks/api/infraManager";

import { ProviderLabel } from "../../components/provider-label";
import { useV4Adapter } from "../../data/adapters";
import { useGo, v4Path } from "../../links";
import { InfraLoadError } from "../resources/load-error";
import { RunsTable } from "../resources/runs-table";
import { SetupChecklist } from "../resources/setup-checklist";
import { infraHref, stackHref, useStackHeader } from "../resources/shared";
import { StartRunDialog } from "../resources/start-run-dialog";

const route = v4Path(
  "/organizations/$orgId/projects/infra-management/$projectId/stacks/$stackId/overview"
);

export const InfraOverviewPage = () => {
  const { orgId, projectId, stackId } = useParams({ from: route });
  const stackHeader = useStackHeader("overview");
  const infraProject = useV4Adapter("infraManager").useInfraProject(projectId, stackId);
  const go = useGo();
  const [starting, setStarting] = useState(false);
  const { runs, resources, variables, settings } = infraProject;
  const applied = runs.filter((run) => run.status === InfraRunStatus.Applied);
  const lastApplied = applied[0];
  const awaiting = runs.filter((run) => run.status === InfraRunStatus.NeedsConfirmation);
  const { vcs, stateBackend } = settings;
  // A run holds the lock while it works, and the run itself is already on this page.
  const manualLock = settings.lock?.heldBy === "run" ? null : settings.lock;
  const setupSteps = getInfraSetupSteps(infraProject);
  const startRunBlocker = infraProject.isPending ? null : getInfraStartRunSetupBlocker(settings);
  const hasChecklistStartRun = Boolean(setupSteps) && runs.length === 0;
  // A project with nothing run yet has only zeros to show.
  const isUnused = Boolean(setupSteps) && runs.length === 0 && resources.length === 0;

  return (
    <TooltipProvider>
      <PageTitle title="Overview" />
      <Stack gap={24}>
        <PageHeader
          {...stackHeader}
          title="Overview"
          description="The current state of this stack's infrastructure and its most recent runs."
          actions={
            hasChecklistStartRun ? undefined : (
              <Button
                variant={awaiting.length ? "outline" : "accent"}
                icon="plus"
                disabledReason={startRunBlocker ?? undefined}
                onClick={() => setStarting(true)}
              >
                Start run
              </Button>
            )
          }
        />
        <InfraLoadError message={infraProject.loadError} />
        {manualLock && (
          <Alert tone="info" title={`State locked by ${manualLock.lockedBy}`}>
            {manualLock.reason || "Runs that change state are blocked until it is unlocked."}
          </Alert>
        )}
        {setupSteps && (
          <SetupChecklist
            orgId={orgId}
            projectId={projectId}
            steps={setupSteps}
            startRunBlocker={startRunBlocker}
            onStartRun={() => setStarting(true)}
          />
        )}
        {awaiting.length > 0 && (
          <Card
            title="Awaiting confirmation"
            description="Review the plan, then confirm to apply it or discard it."
            flush
            action={
              <Button variant="accent" size="sm" asChild>
                <Link {...go.link(stackHref(orgId, projectId, stackId, `/runs/${awaiting[0].id}`))}>
                  Review plan
                </Link>
              </Button>
            }
          >
            <RunsTable orgId={orgId} projectId={projectId} stackId={stackId} runs={awaiting} />
          </Card>
        )}
        {!isUnused && (
          <StatGroup>
            <StatCard
              label="Resources"
              value={infraProject.resourceCount ?? resources.length}
              icon="layers"
              link={go.link(stackHref(orgId, projectId, stackId, "/state"))}
            />
            <StatCard
              label="Last applied"
              value={lastApplied ? formatInfraRelativeTime(lastApplied.createdAt) : <EmptyValue />}
              note={lastApplied?.message}
              icon="history"
              link={
                lastApplied
                  ? go.link(stackHref(orgId, projectId, stackId, `/runs/${lastApplied.id}`))
                  : undefined
              }
            />
            <StatCard
              label="Runs"
              value={runs.length}
              note={`${applied.length} applied`}
              icon="list-checks"
              link={go.link(stackHref(orgId, projectId, stackId, "/runs"))}
            />
            <StatCard
              label="Variables"
              value={variables.length}
              note={`${variables.filter((variable) => variable.sensitive).length} sensitive`}
              icon="braces"
              link={go.link(stackHref(orgId, projectId, stackId, "/variables"))}
            />
          </StatGroup>
        )}
        <Grid columns={2} gap={24}>
          <Card
            title="Version control"
            action={
              <Button variant="outline" size="sm" asChild>
                <Link
                  {...go.link(
                    infraHref(orgId, projectId, "/settings?selectedTab=tab-version-control")
                  )}
                >
                  Configure
                </Link>
              </Button>
            }
          >
            {vcs ? (
              <DataList
                variant="props"
                density="compact"
                items={[
                  [
                    "Provider",
                    <ProviderLabel
                      key="provider"
                      kind="app-connection"
                      value={AppConnection.GitHubIac}
                      size="sm"
                    />
                  ],
                  ["Repository", vcs.repository],
                  ["Branch", settings.branch || vcs.branch],
                  ["Runs on", INFRA_TRIGGER_MODE_DISPLAY[settings.triggerMode].label],
                  ["Speculative plans", vcs.speculativePlansEnabled ? "On pull requests" : "Off"]
                ]}
              />
            ) : (
              <EmptyState
                size="sm"
                icon="git"
                title="No repository connected"
                description="Connect a repository to plan on pull requests and apply on merge."
              />
            )}
          </Card>
          <Card
            title="Execution"
            action={
              <Button variant="outline" size="sm" asChild>
                <Link {...go.link(stackHref(orgId, projectId, stackId, "/settings"))}>
                  Configure
                </Link>
              </Button>
            }
          >
            <DataList
              variant="props"
              density="compact"
              items={[
                ["Engine", getInfraEngineLabel(settings)],
                ["Executor gateway", settings.executor?.name ?? <EmptyValue key="none" />],
                ["Working directory", settings.workingDirectory || "/"],
                ["Apply", settings.autoApply ? "Automatic" : "Manual confirmation"],
                [
                  "State storage",
                  stateBackend.type === InfraStateBackendType.Managed
                    ? "Infisical"
                    : `s3://${stateBackend.bucket}`
                ]
              ]}
            />
          </Card>
        </Grid>
        {!isUnused && (
          <Card
            title="Recent runs"
            flush
            action={
              <Button variant="outline" size="sm" asChild>
                <Link {...go.link(stackHref(orgId, projectId, stackId, "/runs"))}>View all</Link>
              </Button>
            }
          >
            <RunsTable
              orgId={orgId}
              projectId={projectId}
              stackId={stackId}
              runs={runs.slice(0, 5)}
              empty={
                <EmptyState
                  size="sm"
                  icon="list-checks"
                  title="No runs yet"
                  description="Start a run to plan this stack's infrastructure."
                />
              }
            />
          </Card>
        )}
      </Stack>
      {starting && (
        <StartRunDialog
          orgId={orgId}
          projectId={projectId}
          stackId={stackId}
          onOpenChange={setStarting}
        />
      )}
    </TooltipProvider>
  );
};
