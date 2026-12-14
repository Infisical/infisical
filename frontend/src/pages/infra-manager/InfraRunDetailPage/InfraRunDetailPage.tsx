import { useState } from "react";
import { Link, useNavigate, useParams } from "@tanstack/react-router";
import { ArrowLeftIcon, CheckIcon, ListChecksIcon, XIcon } from "lucide-react";

import { PageTitle } from "@app/components/PageTitle";
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  ConfirmationAlertDialog,
  Detail,
  DetailGroup,
  DetailLabel,
  DetailValue,
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
  PageHeader,
  Skeleton,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger
} from "@app/components/v3";
import { useOrganization, useProject } from "@app/context";
import {
  formatInfraDuration,
  countRunChanges,
  formatInfraRelativeTime,
  INFRA_CHANGE_ACTION_DISPLAY,
  INFRA_RUN_KIND_LABELS,
  INFRA_RUN_TRIGGER_LABELS,
  infraManagerActions,
  InfraRunKind,
  InfraRunStatus,
  getInfraRunOutputTab,
  isInfraRunActive,
  isInfraRunRetryable,
  isInfraRunWithoutChanges,
  TInfraResourceChange,
  useInfraProject
} from "@app/hooks/api/infraManager";
import { ProjectType } from "@app/hooks/api/projects/types";

import { InfraLoadError } from "../components/InfraLoadError";
import { ChangeSummary, RunSourceLinks, RunStatusBadge } from "../components/RunBadges";
import { runInfraAction } from "../components/runInfraAction";
import { RunLog } from "../components/RunLog";

const TONE_TEXT = {
  success: "text-success",
  warning: "text-warning",
  danger: "text-danger",
  info: "text-info",
  neutral: "text-muted"
} as const;

const ResourceChangeDiff = ({ change }: { change: TInfraResourceChange }) => (
  <div className="overflow-x-auto rounded-md border border-border bg-container p-3 font-mono text-xs leading-5">
    {change.attributes.map((attribute) => {
      const isAdded = attribute.before === null;
      const isRemoved = attribute.after === null;
      const isUnchanged = attribute.before === attribute.after;
      let tone: keyof typeof TONE_TEXT = "warning";
      let symbol = "~";
      if (isAdded) [tone, symbol] = ["success", "+"];
      else if (isRemoved) [tone, symbol] = ["danger", "-"];
      else if (isUnchanged) [tone, symbol] = ["neutral", " "];
      return (
        <div key={attribute.key} className="flex gap-2 whitespace-pre">
          <span className={TONE_TEXT[tone]}>{symbol}</span>
          <span>{attribute.key}</span>
          <span className="text-muted">=</span>
          {!isAdded && (
            <span className={isRemoved ? TONE_TEXT.danger : "text-muted"}>
              {JSON.stringify(attribute.before)}
            </span>
          )}
          {!isAdded && !isRemoved && !isUnchanged && <span className="text-muted">→</span>}
          {!isRemoved && !isUnchanged && (
            <span className={TONE_TEXT.success}>{JSON.stringify(attribute.after)}</span>
          )}
          {attribute.sensitive && <span className="text-muted"># sensitive</span>}
        </div>
      );
    })}
  </div>
);

export const InfraRunDetailPage = () => {
  const { projectId } = useProject();
  const { currentOrg } = useOrganization();
  const navigate = useNavigate();
  const { runId } = useParams({ strict: false }) as { runId: string };
  const { runs, isPending, loadError } = useInfraProject(projectId, runId);
  const [isConfirmOpen, setIsConfirmOpen] = useState(false);
  // Until the reader picks a tab, the page shows whichever one the run's output is in.
  const [pickedTab, setPickedTab] = useState<string | null>(null);
  const run = runs.find((candidate) => candidate.id === runId);
  const params = { orgId: currentOrg.id, projectId };

  const backLink = (
    <Link to="/organizations/$orgId/projects/infra-management/$projectId/runs" params={params}>
      <ArrowLeftIcon className="size-4" />
      Runs
    </Link>
  );

  if (!run && isPending) {
    return (
      <>
        <PageTitle title="Run" />
        <Skeleton className="h-80 w-full" />
      </>
    );
  }

  if (!run) {
    return (
      <div className="mx-auto flex w-full max-w-8xl flex-col">
        <PageTitle title="Run" />
        <PageHeader scope={ProjectType.InfraManager} title="Run" backLink={backLink} />
        {loadError ? (
          <InfraLoadError message={loadError} />
        ) : (
          <Empty className="border">
            <EmptyHeader>
              <EmptyTitle>Run not found</EmptyTitle>
              <EmptyDescription>It may have been removed, or the link is wrong.</EmptyDescription>
            </EmptyHeader>
          </Empty>
        )}
      </div>
    );
  }

  const isDestroy = run.kind === InfraRunKind.Destroy;
  const needsConfirmation = run.status === InfraRunStatus.NeedsConfirmation;

  // A log still being written, or one that ended in an error, is read from its last lines.
  const opensLogAtEnd = isInfraRunActive(run) || run.status === InfraRunStatus.Errored;
  return (
    <div className="mx-auto mb-6 flex w-full max-w-8xl flex-col gap-5">
      <PageTitle title={run.message} />
      <div className="flex flex-col">
        <PageHeader
          backLink={backLink}
          scope={ProjectType.InfraManager}
          icon={ListChecksIcon}
          title={run.pullRequestNumber ? `${run.message} (#${run.pullRequestNumber})` : run.message}
          description={`${INFRA_RUN_KIND_LABELS[run.kind]} started by ${run.createdBy} ${formatInfraRelativeTime(run.createdAt).toLowerCase()}`}
        >
          <div className="flex items-center gap-2">
            {needsConfirmation && (
              <>
                <Button
                  variant="outline"
                  onClick={() => {
                    runInfraAction(
                      infraManagerActions.discardRun(projectId, run.id),
                      "Run discarded",
                      "Couldn't discard the run"
                    );
                  }}
                >
                  <XIcon />
                  Discard
                </Button>
                <Button
                  variant={isDestroy ? "danger" : "project"}
                  onClick={() => {
                    if (isDestroy) {
                      setIsConfirmOpen(true);
                      return;
                    }
                    setPickedTab(null);
                    runInfraAction(
                      infraManagerActions.confirmRun(projectId, run.id),
                      "Apply started",
                      "Couldn't confirm the run"
                    );
                  }}
                >
                  <CheckIcon />
                  {isDestroy ? "Confirm Destroy" : "Confirm & Apply"}
                </Button>
              </>
            )}
            {isInfraRunRetryable(run) && (
              <Button
                variant="outline"
                onClick={async () => {
                  let retryId = "";
                  const isStarted = await runInfraAction(
                    infraManagerActions.retryRun(projectId, run.id).then((retry) => {
                      retryId = retry.id;
                    }),
                    "Run started",
                    "Couldn't retry the run"
                  );
                  if (isStarted)
                    navigate({
                      to: "/organizations/$orgId/projects/infra-management/$projectId/runs/$runId",
                      params: { orgId: currentOrg.id, projectId, runId: retryId }
                    });
                }}
              >
                Retry Run
              </Button>
            )}
            {isInfraRunActive(run) && (
              <Button
                variant="outline"
                onClick={() =>
                  runInfraAction(
                    infraManagerActions.cancelRun(projectId, run.id),
                    "Run canceled",
                    "Couldn't cancel the run"
                  )
                }
              >
                Cancel Run
              </Button>
            )}
          </div>
        </PageHeader>
      </div>

      <InfraLoadError message={loadError} />
      {run.errorMessage && (
        <Alert variant="danger">
          <AlertTitle>Apply failed</AlertTitle>
          <AlertDescription>
            <p className="font-mono text-xs">{run.errorMessage}</p>
          </AlertDescription>
        </Alert>
      )}
      {isInfraRunWithoutChanges(run) && (
        <Alert variant="success">
          <AlertTitle>No changes</AlertTitle>
          <AlertDescription>
            <p>The plan finished. Your infrastructure already matches the configuration.</p>
          </AlertDescription>
        </Alert>
      )}
      {needsConfirmation && (
        <Alert variant="warning">
          <AlertTitle>This plan is waiting for confirmation</AlertTitle>
          <AlertDescription>
            <p>Nothing changes until you confirm. State stays reserved for this run meanwhile.</p>
          </AlertDescription>
        </Alert>
      )}

      <Card>
        <CardContent>
          <DetailGroup className="grid grid-cols-2 gap-x-8 gap-y-4 lg:grid-cols-4">
            <Detail>
              <DetailLabel>Status</DetailLabel>
              <DetailValue>
                <RunStatusBadge run={run} />
              </DetailValue>
            </Detail>
            <Detail>
              <DetailLabel>Changes</DetailLabel>
              <DetailValue>
                <ChangeSummary run={run} />
              </DetailValue>
            </Detail>
            <Detail>
              <DetailLabel>Source</DetailLabel>
              <DetailValue>
                <RunSourceLinks run={run} />
              </DetailValue>
            </Detail>
            <Detail>
              <DetailLabel>Trigger</DetailLabel>
              <DetailValue>{INFRA_RUN_TRIGGER_LABELS[run.trigger]}</DetailValue>
            </Detail>
            <Detail>
              <DetailLabel>Ran On</DetailLabel>
              <DetailValue>{run.executorName || "-"}</DetailValue>
            </Detail>
            <Detail>
              <DetailLabel>Engine</DetailLabel>
              <DetailValue>{run.engineLabel}</DetailValue>
            </Detail>
            <Detail>
              <DetailLabel>Duration</DetailLabel>
              <DetailValue>{formatInfraDuration(run.durationSeconds)}</DetailValue>
            </Detail>
            <Detail>
              <DetailLabel>Run ID</DetailLabel>
              <DetailValue className="font-mono text-xs">{run.id}</DetailValue>
            </Detail>
          </DetailGroup>
        </CardContent>
      </Card>

      <Tabs value={pickedTab ?? getInfraRunOutputTab(run)} onValueChange={setPickedTab}>
        <TabsList>
          <TabsTrigger value="plan">Plan</TabsTrigger>
          <TabsTrigger value="plan-log">Plan Log</TabsTrigger>
          <TabsTrigger value="apply-log" disabled={!run.applyLog}>
            Apply Log
          </TabsTrigger>
        </TabsList>
        <TabsContent value="plan">
          <Card>
            <CardHeader>
              <CardTitle>Planned Changes</CardTitle>
              <CardDescription>
                What this run {run.status === InfraRunStatus.Applied ? "changed" : "would change"}{" "}
                in your infrastructure.
              </CardDescription>
            </CardHeader>
            <CardContent>
              {run.resourceChanges.length === 0 ? (
                <Empty className="border">
                  <EmptyHeader>
                    <EmptyTitle>
                      {isInfraRunActive(run) ? "Plan in progress" : "No changes"}
                    </EmptyTitle>
                    <EmptyDescription>
                      {isInfraRunActive(run)
                        ? "Changes appear here when the plan finishes."
                        : "Your infrastructure matches the configuration."}
                    </EmptyDescription>
                  </EmptyHeader>
                </Empty>
              ) : (
                <Accordion type="multiple" defaultValue={run.resourceChanges.map((c) => c.address)}>
                  {run.resourceChanges.map((change) => {
                    const display = INFRA_CHANGE_ACTION_DISPLAY[change.action];
                    return (
                      <AccordionItem key={change.address} value={change.address}>
                        <AccordionTrigger>
                          <span className="flex items-center gap-3">
                            <Badge variant={display.tone}>{display.label}</Badge>
                            <span className="font-mono text-sm">{change.address}</span>
                          </span>
                        </AccordionTrigger>
                        <AccordionContent>
                          <ResourceChangeDiff change={change} />
                        </AccordionContent>
                      </AccordionItem>
                    );
                  })}
                </Accordion>
              )}
            </CardContent>
          </Card>
        </TabsContent>
        <TabsContent value="plan-log">
          <RunLog label="Plan output" log={run.planLog} startAtEnd={opensLogAtEnd} />
        </TabsContent>
        <TabsContent value="apply-log">
          <RunLog label="Apply output" log={run.applyLog ?? ""} startAtEnd={opensLogAtEnd} />
        </TabsContent>
      </Tabs>

      <ConfirmationAlertDialog
        isOpen={isConfirmOpen}
        onOpenChange={setIsConfirmOpen}
        title="Destroy all resources"
        description={`This destroys ${countRunChanges(run).destroy} resources managed by this project. This cannot be undone.`}
        confirmKey="destroy"
        confirmLabel="Destroy"
        onConfirm={() => {
          setPickedTab(null);
          runInfraAction(
            infraManagerActions.confirmRun(projectId, run.id),
            "Destroy started",
            "Couldn't confirm the run"
          );
          setIsConfirmOpen(false);
        }}
      />
    </div>
  );
};
