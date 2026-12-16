import { useState } from "react";
import { FilterBar } from "@infisical/cipher/patterns/filter-bar";
import { Button } from "@infisical/cipher/ui/button";
import { EmptyState } from "@infisical/cipher/ui/empty";
import { Input } from "@infisical/cipher/ui/input";
import { Stack } from "@infisical/cipher/ui/layout";
import { NoResultsState } from "@infisical/cipher/ui/no-results";
import { PageHeader } from "@infisical/cipher/ui/page-header";
import { Tabs } from "@infisical/cipher/ui/tabs";
import { TooltipProvider } from "@infisical/cipher/ui/tooltip";
import { useParams } from "@tanstack/react-router";

import { PageTitle } from "@app/components/PageTitle";
import {
  getInfraStartRunSetupBlocker,
  InfraRunKind,
  InfraRunStatus,
  isInfraRunActive,
  type TInfraRun
} from "@app/hooks/api/infraManager";

import { useV4Adapter } from "../../data/adapters";
import { v4Path } from "../../links";
import { InfraLoadError } from "../resources/load-error";
import { RunsTable } from "../resources/runs-table";
import { useStackHeader } from "../resources/shared";
import { StartRunDialog } from "../resources/start-run-dialog";

const route = v4Path(
  "/organizations/$orgId/projects/infra-management/$projectId/stacks/$stackId/runs/"
);

const VIEWS: { value: string; label: string; match: (run: TInfraRun) => boolean }[] = [
  { value: "all", label: "All", match: () => true },
  {
    value: "attention",
    label: "Needs attention",
    match: (run) =>
      run.status === InfraRunStatus.NeedsConfirmation ||
      run.status === InfraRunStatus.Errored ||
      isInfraRunActive(run)
  },
  { value: "applied", label: "Applied", match: (run) => run.status === InfraRunStatus.Applied },
  {
    value: "speculative",
    label: "Speculative",
    match: (run) => run.kind === InfraRunKind.Speculative
  }
];

export const InfraRunsPage = () => {
  const { orgId, projectId, stackId } = useParams({ from: route });
  const stackHeader = useStackHeader("runs");
  const { runs, settings, isPending, loadError, hasMoreRuns, isLoadingMoreRuns, loadMoreRuns } =
    useV4Adapter("infraManager").useInfraProject(projectId, stackId);
  const startRunBlocker = isPending ? null : getInfraStartRunSetupBlocker(settings);
  const [view, setView] = useState("all");
  const [search, setSearch] = useState("");
  const [starting, setStarting] = useState(false);
  const term = search.trim().toLowerCase();
  const active = VIEWS.find((entry) => entry.value === view) ?? VIEWS[0];
  const visible = runs.filter(
    (run) =>
      active.match(run) &&
      (!term ||
        [run.message, run.branch, run.commitSha, run.createdBy].some((value) =>
          value.toLowerCase().includes(term)
        ))
  );

  let empty = (
    <EmptyState
      icon="list-checks"
      title="No runs yet"
      description="A run plans your configuration and, once confirmed, applies it."
      actions={
        <Button
          variant="accent"
          icon="plus"
          disabledReason={startRunBlocker ?? undefined}
          onClick={() => setStarting(true)}
        >
          Start run
        </Button>
      }
    />
  );
  if (term) empty = <NoResultsState onClear={() => setSearch("")} />;
  else if (runs.length > 0)
    empty = (
      <EmptyState
        icon="list-checks"
        title="No runs in this view"
        actions={
          <Button variant="outline" onClick={() => setView("all")}>
            Show all runs
          </Button>
        }
      />
    );

  return (
    <TooltipProvider>
      <PageTitle title="Runs" />
      <Stack gap={24}>
        <PageHeader
          {...stackHeader}
          title="Runs"
          description="Plans and applies for this stack, including speculative plans from pull requests."
          actions={
            <Button
              variant="accent"
              icon="plus"
              disabledReason={startRunBlocker ?? undefined}
              onClick={() => setStarting(true)}
            >
              Start run
            </Button>
          }
          tabs={
            <Tabs
              label="Run views"
              value={view}
              onChange={setView}
              tabs={VIEWS.map((entry) => ({
                value: entry.value,
                label: entry.label,
                count: entry.value === "all" ? undefined : runs.filter(entry.match).length
              }))}
            />
          }
        />
        <InfraLoadError message={loadError} />
        <FilterBar
          label="Run filters"
          searchValue={search}
          search={
            <Input
              icon="search"
              aria-label="Search runs"
              placeholder="Search by message, branch, commit or author..."
              slashShortcut
              value={search}
              onChange={(event) => setSearch(event.target.value)}
            />
          }
        />
        <RunsTable
          orgId={orgId}
          projectId={projectId}
          stackId={stackId}
          runs={visible}
          empty={empty}
        />
        {hasMoreRuns && (
          <Button variant="outline" loading={isLoadingMoreRuns} onClick={loadMoreRuns}>
            Load older runs
          </Button>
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
