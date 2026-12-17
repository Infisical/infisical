import { useState } from "react";
import { ListChecksIcon, SearchIcon } from "lucide-react";

import { PageTitle } from "@app/components/PageTitle";
import {
  Button,
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
  PageHeader,
  Tabs,
  TabsList,
  TabsTrigger
} from "@app/components/v3";
import {
  InfraRunKind,
  InfraRunStatus,
  isInfraRunActive,
  TInfraRun,
  useInfraProject
} from "@app/hooks/api/infraManager";
import { ProjectType } from "@app/hooks/api/projects/types";

import { InfraLoadError } from "../components/InfraLoadError";
import { RunsTable } from "../components/RunsTable";
import { StackNav } from "../components/StackNav";
import { StartRunButton } from "../components/StartRunButton";
import { useInfraStackRef } from "../components/useInfraScope";

enum RunFilter {
  All = "all",
  NeedsAttention = "needs-attention",
  Speculative = "speculative",
  Applied = "applied"
}

const FILTERS: Record<RunFilter, { label: string; matches: (run: TInfraRun) => boolean }> = {
  [RunFilter.All]: { label: "All", matches: () => true },
  [RunFilter.NeedsAttention]: {
    label: "Needs Attention",
    matches: (run) =>
      isInfraRunActive(run) ||
      [InfraRunStatus.NeedsConfirmation, InfraRunStatus.Errored].includes(run.status)
  },
  [RunFilter.Speculative]: {
    label: "Speculative",
    matches: (run) => run.kind === InfraRunKind.Speculative
  },
  [RunFilter.Applied]: {
    label: "Applied",
    matches: (run) => run.status === InfraRunStatus.Applied
  }
};

export const InfraRunsPage = () => {
  const stack = useInfraStackRef();
  const { projectId, stackId } = stack;
  const { runs, loadError, hasMoreRuns, isLoadingMoreRuns, loadMoreRuns } = useInfraProject(
    projectId,
    stackId
  );
  const [filter, setFilter] = useState(RunFilter.All);
  const [search, setSearch] = useState("");

  const term = search.trim().toLowerCase();
  const displayed = runs.filter(
    (run) =>
      FILTERS[filter].matches(run) &&
      (!term ||
        [run.message, run.branch, run.commitSha, run.createdBy].some((value) =>
          value.toLowerCase().includes(term)
        ))
  );

  return (
    <div className="mx-auto mb-6 flex w-full max-w-8xl flex-col">
      <PageTitle title="Runs" />
      <StackNav />{" "}
      <PageHeader
        scope={ProjectType.InfraManager}
        icon={ListChecksIcon}
        title="Runs"
        description="Every plan and apply for this stack, including speculative plans from pull requests."
      />
      <InfraLoadError message={loadError} />
      <Card>
        <CardHeader>
          <CardTitle>Runs</CardTitle>
          <CardDescription>
            A run plans your changes and, once confirmed, applies them. Speculative plans never
            change infrastructure.
          </CardDescription>
          <CardAction>
            <StartRunButton />
          </CardAction>
        </CardHeader>
        {runs.length > 0 && (
          <CardContent className="flex flex-wrap items-center gap-3">
            <Tabs value={filter} onValueChange={(value) => setFilter(value as RunFilter)}>
              <TabsList>
                {Object.values(RunFilter).map((value) => (
                  <TabsTrigger key={value} value={value}>
                    {FILTERS[value].label}
                    <span className="text-xs text-muted">
                      {runs.filter(FILTERS[value].matches).length}
                    </span>
                  </TabsTrigger>
                ))}
              </TabsList>
            </Tabs>
            <InputGroup className="min-w-64 flex-1">
              <InputGroupAddon>
                <SearchIcon />
              </InputGroupAddon>
              <InputGroupInput
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search runs by message, branch, commit or user..."
              />
            </InputGroup>
          </CardContent>
        )}
        {displayed.length === 0 ? (
          <CardContent>
            <Empty className="border">
              <EmptyHeader>
                <EmptyTitle>
                  {runs.length ? "No runs match your filters" : "No runs yet"}
                </EmptyTitle>
                <EmptyDescription>
                  {runs.length
                    ? "Try a different filter or search term."
                    : "Start a run, or connect a repository in Settings to run on every push."}
                </EmptyDescription>
              </EmptyHeader>
            </Empty>
          </CardContent>
        ) : (
          <RunsTable runs={displayed} />
        )}
        {hasMoreRuns && (
          <CardContent>
            <Button variant="outline" isPending={isLoadingMoreRuns} onClick={loadMoreRuns}>
              Load Older Runs
            </Button>
          </CardContent>
        )}
      </Card>
    </div>
  );
};
