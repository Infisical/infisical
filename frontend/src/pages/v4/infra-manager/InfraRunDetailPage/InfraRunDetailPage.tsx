import { useState } from "react";
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger
} from "@infisical/cipher/ui/accordion";
import { Alert } from "@infisical/cipher/ui/alert";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle
} from "@infisical/cipher/ui/alert-dialog";
import { Badge } from "@infisical/cipher/ui/badge";
import { Button } from "@infisical/cipher/ui/button";
import { Card } from "@infisical/cipher/ui/card";
import { CodeBlock } from "@infisical/cipher/ui/code-block";
import { EmptyState } from "@infisical/cipher/ui/empty";
import { DetailLayout, Inline, Stack } from "@infisical/cipher/ui/layout";
import { Link as TextLink } from "@infisical/cipher/ui/link";
import { DataList } from "@infisical/cipher/ui/list";
import { PageHeader } from "@infisical/cipher/ui/page-header";
import { Skeleton } from "@infisical/cipher/ui/skeleton";
import { Meta } from "@infisical/cipher/ui/text";
import { TooltipProvider } from "@infisical/cipher/ui/tooltip";
import { Link, useNavigate, useParams, useSearch } from "@tanstack/react-router";

import { PageTitle } from "@app/components/PageTitle";
import {
  formatInfraDuration,
  countRunChanges,
  getInfraPlanOmissionNotice,
  formatInfraRelativeTime,
  getInfraApplyResults,
  InfraApplyStatus,
  INFRA_CHANGE_ACTION_DISPLAY,
  INFRA_RUN_KIND_LABELS,
  INFRA_RUN_TRIGGER_LABELS,
  InfraRunKind,
  InfraRunStatus,
  getInfraRunSections,
  getInfraRunWait,
  isInfraRunActive,
  TInfraRunSectionId,
  isInfraRunFinishedSpeculativePlan,
  isInfraRunRetryable,
  isInfraRunWithoutChanges,
  type TInfraResourceChange,
  type TInfraRun
} from "@app/hooks/api/infraManager";

import { useV4Adapter } from "../../data/adapters";
import { useGo, v4Path } from "../../links";
import { InfraLoadError } from "../resources/load-error";
import { RunLog } from "../resources/run-log";
import {
  attempt,
  BADGE_TONE,
  ChangeSummary,
  stackHref,
  RunKindBadge,
  RunStatusBadge
} from "../resources/shared";

import styles from "../resources/run-log.module.css";

const route = v4Path(
  "/organizations/$orgId/projects/infra-management/$projectId/stacks/$stackId/runs/$runId"
);

const attributeLine = ({
  key,
  before,
  after,
  sensitive,
  forcesReplacement
}: TInfraResourceChange["attributes"][number]) => {
  const show = (value: string | null) => (sensitive ? "(sensitive value)" : (value ?? "null"));
  const note = forcesReplacement ? " # forces replacement" : "";
  if (before === null) return `+ ${key} = ${show(after)}${note}`;
  if (after === null) return `- ${key} = ${show(before)}${note}`;
  return `~ ${key} = ${show(before)} -> ${show(after)}${note}`;
};

// The engine pads its error with blank lines and repeats the address the block's header already shows.
const applyErrorLines = (error: string, address: string) =>
  error
    .split("\n")
    .filter((line) => line.trim() && line.trim() !== `with ${address},`)
    .join("\n");

const APPLY_STATUS_DISPLAY: Record<
  InfraApplyStatus,
  { label: string; tone: "ok" | "bad" | "outline" | "info"; isRunning?: boolean }
> = {
  [InfraApplyStatus.Applied]: { label: "Applied", tone: "ok" },
  [InfraApplyStatus.Failed]: { label: "Failed", tone: "bad" },
  [InfraApplyStatus.NotApplied]: { label: "Not applied", tone: "outline" },
  [InfraApplyStatus.Unknown]: { label: "Unknown", tone: "outline" },
  [InfraApplyStatus.Applying]: { label: "Applying", tone: "info", isRunning: true },
  [InfraApplyStatus.Waiting]: { label: "Waiting", tone: "outline" }
};

const PlanChangeList = ({ run }: { run: TInfraRun }) => {
  if (run.resourceChanges.length === 0)
    return (
      <EmptyState
        size="sm"
        icon="check-c"
        title={isInfraRunActive(run) ? "Planning" : "No changes"}
        description={
          isInfraRunActive(run)
            ? "Resource changes show here once the plan finishes."
            : "Your infrastructure matches the configuration."
        }
      />
    );
  const results = getInfraApplyResults(run);
  return (
    <Accordion type="multiple" defaultValue={run.resourceChanges.map((change) => change.address)}>
      {run.resourceChanges.map((change) => {
        const display = INFRA_CHANGE_ACTION_DISPLAY[change.action];
        const result = results?.get(change.address);
        const applied = result && APPLY_STATUS_DISPLAY[result.status];
        const attributes = change.attributes.map(attributeLine).join("\n");
        const reason = change.reason ? `# ${change.reason}\n` : "";
        return (
          <AccordionItem key={change.address} value={change.address}>
            <AccordionTrigger>
              <Inline gap={8}>
                <Badge tone={BADGE_TONE[display.tone]}>{display.label}</Badge>
                <Meta mono>{change.address}</Meta>
                {applied && (
                  <Badge tone={applied.tone} dot={applied.isRunning}>
                    {applied.label}
                  </Badge>
                )}
              </Inline>
            </AccordionTrigger>
            <AccordionContent>
              {result?.error ? (
                <CodeBlock
                  label={change.provider}
                  copyValue={`${result.error}\n\n${reason}${attributes}`}
                >
                  <pre data-slot="code-block-content" className={styles.log}>
                    <span className={styles.changeError}>
                      {applyErrorLines(result.error, change.address)}
                    </span>
                    {reason && <span className={styles.muted}>{reason}</span>}
                    {attributes}
                  </pre>
                </CodeBlock>
              ) : (
                <CodeBlock label={change.provider} code={`${reason}${attributes}`} />
              )}
            </AccordionContent>
          </AccordionItem>
        );
      })}
    </Accordion>
  );
};

const PlanChanges = ({ run }: { run: TInfraRun }) => {
  if (run.planPending) return <Skeleton height={160} />;
  const notice = getInfraPlanOmissionNotice(run);
  if (!notice) return <PlanChangeList run={run} />;
  return (
    <Stack gap={12}>
      <Alert tone="warn" title="Not every change is shown">
        {notice}
      </Alert>
      <PlanChangeList run={run} />
    </Stack>
  );
};

export const InfraRunDetailPage = () => {
  const { orgId, projectId, stackId, runId } = useParams({ from: route });
  const stack = { projectId, stackId };
  const { useInfraProject, actions } = useV4Adapter("infraManager");
  const { runs, settings, isPending, loadError } = useInfraProject(projectId, stackId, runId);
  const go = useGo();
  const run = runs.find((entry) => entry.id === runId);
  // A section the reader opened or closed stays that way; the rest follow the run.
  const [toggled, setToggled] = useState<Partial<Record<TInfraRunSectionId, boolean>>>({});
  const [confirming, setConfirming] = useState(false);
  const [isRetrying, setIsRetrying] = useState(false);
  const { planAgain: isPlanAgainRequested } = useSearch({ from: route });
  const navigate = useNavigate({ from: route });
  const dismissPlanAgain = () => navigate({ search: {}, replace: true });
  const runsHref = stackHref(orgId, projectId, stackId, "/runs");

  if (!run && isPending)
    return (
      <>
        <PageTitle title="Run" />
        <Skeleton height={320} />
      </>
    );

  if (!run && loadError)
    return (
      <>
        <PageTitle title="Run" />
        <InfraLoadError message={loadError} />
      </>
    );

  if (!run)
    return (
      <>
        <PageTitle title="Run" />
        <EmptyState
          icon="list-checks"
          title="Run not found"
          description="It may belong to another project."
          actions={
            <Button variant="outline" asChild>
              <Link {...go.link(runsHref)}>Back to runs</Link>
            </Button>
          }
        />
      </>
    );

  const isDestroy = run.kind === InfraRunKind.Destroy;
  const needsConfirmation = run.status === InfraRunStatus.NeedsConfirmation;
  const confirm = () => {
    attempt(actions.confirmRun(stack, run.id), "Apply started", "Couldn't confirm the run");
  };

  const retry = async () => {
    if (isRetrying) return;
    setIsRetrying(true);
    let retryId = "";
    const isStarted = await attempt(
      actions.retryRun(stack, run.id).then((started) => {
        retryId = started.id;
      }),
      "Run started",
      "Couldn't retry the run"
    );
    setIsRetrying(false);
    if (isStarted) go(stackHref(orgId, projectId, stackId, `/runs/${retryId}`));
  };

  const links = run.links ?? {};
  const external = (href: string | undefined, label: string) =>
    href ? (
      <TextLink key={label} href={href} target="_blank" rel="noopener noreferrer">
        {label}
      </TextLink>
    ) : (
      label
    );
  const title = run.pullRequestNumber ? `${run.message} (#${run.pullRequestNumber})` : run.message;

  const wait = getInfraRunWait(run, settings.lock, runs);
  const sections = getInfraRunSections(run, wait);
  const open = sections
    .filter((section) => toggled[section.id] ?? section.isOpen)
    .map((section) => section.id);
  const onOpenChange = (next: string[]) =>
    setToggled((current) => {
      const updated = { ...current };
      sections.forEach(({ id }) => {
        if (next.includes(id) !== open.includes(id)) updated[id] = next.includes(id);
      });
      return updated;
    });
  // A log still being written, or one that ended in an error, is read from its last lines.
  const opensLogAtEnd = isInfraRunActive(run) || run.status === InfraRunStatus.Errored;
  return (
    <TooltipProvider>
      <PageTitle title={title} />
      <Stack gap={24}>
        <PageHeader
          title={title}
          breadcrumb={[{ label: "Runs", link: go.link(runsHref) }]}
          badges={
            <>
              <RunStatusBadge run={run} />
              <RunKindBadge run={run} />
            </>
          }
          actions={
            <>
              {needsConfirmation && (
                <>
                  <Button
                    variant="outline"
                    onClick={() => {
                      attempt(
                        actions.discardRun(stack, run.id),
                        "Plan discarded",
                        "Couldn't discard the plan"
                      );
                    }}
                  >
                    Discard
                  </Button>
                  <Button
                    variant={isDestroy ? "destructive" : "accent"}
                    icon="check"
                    disabledReason={run.planPending ? "The plan is still loading" : undefined}
                    onClick={() => (isDestroy ? setConfirming(true) : confirm())}
                  >
                    {isDestroy ? "Confirm and destroy" : "Confirm and apply"}
                  </Button>
                </>
              )}
              {isInfraRunRetryable(run) && (
                <Button variant="outline" onClick={retry}>
                  {isInfraRunFinishedSpeculativePlan(run) ? "Plan again" : "Retry run"}
                </Button>
              )}
              {isInfraRunActive(run) && (
                <Button
                  variant="outline"
                  icon="x"
                  onClick={() => {
                    attempt(
                      actions.cancelRun(stack, run.id),
                      "Run canceled",
                      "Couldn't cancel the run"
                    );
                  }}
                >
                  Cancel run
                </Button>
              )}
            </>
          }
        />
        <InfraLoadError message={loadError} />
        {run.errorMessage && (
          <Alert
            tone={run.status === InfraRunStatus.Canceled ? "info" : "bad"}
            title={run.status === InfraRunStatus.Canceled ? "Run canceled" : "Run failed"}
          >
            {run.errorMessage}
          </Alert>
        )}
        {isInfraRunWithoutChanges(run) && (
          <Alert tone="ok" title="No changes">
            The plan finished. Your infrastructure already matches the configuration.
          </Alert>
        )}
        {wait && (
          <Alert tone="info" title={wait.title}>
            {wait.description}
            {wait.blockingRunId && (
              <div className="mt-3 flex items-center gap-2">
                <Button asChild variant="outline" size="sm">
                  <Link
                    {...go.link(
                      stackHref(orgId, projectId, stackId, `/runs/${wait.blockingRunId}`)
                    )}
                  >
                    View {wait.blockingRun ? `"${wait.blockingRun.message}"` : "that run"}
                  </Link>
                </Button>
                {wait.startsOnDiscard && (
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => {
                      attempt(
                        actions.discardRun(stack, wait.blockingRunId as string),
                        "Earlier run discarded",
                        "Couldn't discard the earlier run"
                      );
                    }}
                  >
                    Discard it and run this instead
                  </Button>
                )}
              </div>
            )}
          </Alert>
        )}
        {needsConfirmation && (
          <Alert tone="warn" title="This plan needs confirmation">
            Review the changes below, then confirm to apply them or discard the plan.
          </Alert>
        )}
        <DetailLayout
          asideLabel="Details"
          aside={
            <Card variant="framed" title="Details">
              <DataList
                variant="props"
                density="compact"
                items={[
                  ["Changes", <ChangeSummary key="changes" run={run} />],
                  ["Type", INFRA_RUN_KIND_LABELS[run.kind]],
                  ["Trigger", INFRA_RUN_TRIGGER_LABELS[run.trigger]],
                  ["Started by", run.createdBy],
                  ["Started", formatInfraRelativeTime(run.createdAt)],
                  ["Duration", formatInfraDuration(run.durationSeconds)],
                  ["Branch", external(links.branch, run.branch)],
                  ["Commit", external(links.commit, run.commitSha)],
                  ...(run.pullRequestNumber
                    ? ([
                        ["Pull request", external(links.pullRequest, `#${run.pullRequestNumber}`)]
                      ] as const)
                    : []),
                  ["Engine", run.engineLabel],
                  ["Executor gateway", run.executorName]
                ]}
              />
            </Card>
          }
        >
          <Accordion type="multiple" value={open} onValueChange={onOpenChange}>
            {sections.map((section) => (
              <AccordionItem key={section.id} value={section.id}>
                <AccordionTrigger>
                  <Inline gap={8}>
                    <Meta>{section.title}</Meta>
                    <Badge tone={BADGE_TONE[section.tone]} dot={section.isRunning}>
                      {section.status}
                    </Badge>
                    {section.id === "changes" && <ChangeSummary run={run} />}
                  </Inline>
                </AccordionTrigger>
                <AccordionContent>
                  {section.id === "plan" && (
                    <RunLog label="Plan log" log={run.planLog} startAtEnd={opensLogAtEnd} />
                  )}
                  {section.id === "changes" && <PlanChanges run={run} />}
                  {section.id === "apply" && (
                    <RunLog label="Apply log" log={run.applyLog ?? ""} startAtEnd={opensLogAtEnd} />
                  )}
                </AccordionContent>
              </AccordionItem>
            ))}
          </Accordion>
        </DetailLayout>
      </Stack>
      <AlertDialog open={confirming} onOpenChange={setConfirming}>
        <AlertDialogContent tone="danger" confirmText="destroy">
          <AlertDialogHeader>
            <AlertDialogTitle>Destroy every resource in this plan?</AlertDialogTitle>
            <AlertDialogDescription>
              {`This removes ${countRunChanges(run).destroy} resources from your cloud account. It can't be undone.`}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction variant="destructive" onClick={confirm}>
              Destroy resources
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <AlertDialog
        open={Boolean(isPlanAgainRequested) && isInfraRunRetryable(run)}
        onOpenChange={(isOpen) => !isOpen && dismissPlanAgain()}
      >
        <AlertDialogContent pending={isRetrying}>
          <AlertDialogHeader>
            <AlertDialogTitle>Plan this commit again?</AlertDialogTitle>
            <AlertDialogDescription>
              This starts a new plan of the same commit. The pull request is updated when it
              finishes.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction loading={isRetrying} onClick={retry}>
              Plan again
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </TooltipProvider>
  );
};
