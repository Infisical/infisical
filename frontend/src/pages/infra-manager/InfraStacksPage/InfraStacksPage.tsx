import { useState } from "react";
import { LayersIcon, LockIcon, PlusIcon } from "lucide-react";

import { PageTitle } from "@app/components/PageTitle";
import {
  Badge,
  Button,
  Card,
  CardContent,
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
  PageHeader,
  RowLink,
  Skeleton,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow
} from "@app/components/v3";
import {
  ProjectPermissionSub,
  useOrganization,
  useProject,
  useProjectPermission
} from "@app/context";
import { ProjectPermissionIacSettingsActions } from "@app/context/ProjectPermissionContext/types";
import {
  formatInfraRelativeTime,
  getInfraSetupSteps,
  INFRA_STACK_COPY,
  InfraSetupStep,
  useInfraProject
} from "@app/hooks/api/infraManager";
import { ProjectType } from "@app/hooks/api/projects/types";

import { InfraLoadError } from "../components/InfraLoadError";
import { InfraSetupChecklist } from "../components/InfraSetupChecklist";
import { RunStatusBadge } from "../components/RunBadges";
import { CreateStackDialog } from "./CreateStackDialog";

export const InfraStacksPage = () => {
  const { projectId, currentProject } = useProject();
  const { currentOrg } = useOrganization();
  const { permission } = useProjectPermission();
  const canEdit = permission.can(
    ProjectPermissionIacSettingsActions.Edit,
    ProjectPermissionSub.IacSettings
  );
  const infraProject = useInfraProject(projectId, null);
  const { stacks, isPending, loadError } = infraProject;
  const [isCreating, setIsCreating] = useState(false);
  // The first run belongs to a stack, so only the project's own steps are listed here.
  const setupSteps = getInfraSetupSteps(infraProject)?.filter(
    ({ step }) => step !== InfraSetupStep.FirstRun
  );
  const setupPending = Boolean(setupSteps?.some((step) => !step.isComplete));

  return (
    <div className="mx-auto mb-6 flex w-full max-w-8xl flex-col gap-5">
      <PageTitle title="Stacks" />
      <PageHeader
        scope={ProjectType.InfraManager}
        icon={LayersIcon}
        title={currentProject.name}
        description={currentProject.description || INFRA_STACK_COPY.listDescription}
      >
        {canEdit && (
          // While setup is unfinished its next step is the page's one primary action.
          <Button
            variant={setupPending ? "outline" : "project"}
            onClick={() => setIsCreating(true)}
          >
            <PlusIcon />
            Create Stack
          </Button>
        )}
      </PageHeader>
      <InfraLoadError message={loadError} />
      {setupPending && setupSteps && <InfraSetupChecklist steps={setupSteps} />}

      <Card>
        {isPending && (
          <CardContent>
            <Skeleton className="h-24 w-full" />
          </CardContent>
        )}
        {!isPending && stacks.length === 0 && (
          <CardContent>
            <Empty className="border">
              <EmptyHeader>
                <EmptyTitle>{INFRA_STACK_COPY.emptyTitle}</EmptyTitle>
                <EmptyDescription>{INFRA_STACK_COPY.emptyDescription}</EmptyDescription>
              </EmptyHeader>
            </Empty>
          </CardContent>
        )}
        {!isPending && stacks.length > 0 && (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="w-1/4">Stack</TableHead>
                <TableHead>Status</TableHead>
                <TableHead className="w-1/4">Last Run</TableHead>
                <TableHead>Folder</TableHead>
                <TableHead>Branch</TableHead>
                <TableHead>Engine</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {stacks.map((stack) => (
                <TableRow key={stack.id} linked>
                  <TableCell>
                    <RowLink
                      to="/organizations/$orgId/projects/infra-management/$projectId/stacks/$stackId/overview"
                      params={{ orgId: currentOrg.id, projectId, stackId: stack.id }}
                      className="flex flex-col gap-0.5"
                    >
                      <span className="flex items-center gap-2 font-medium">
                        {stack.name}
                        {stack.isLocked && (
                          <LockIcon aria-label="State locked" className="size-3.5 text-muted" />
                        )}
                      </span>
                      {stack.description && (
                        <span className="text-xs text-muted">{stack.description}</span>
                      )}
                    </RowLink>
                  </TableCell>
                  <TableCell>
                    {stack.latestRun ? (
                      <RunStatusBadge run={stack.latestRun} />
                    ) : (
                      <Badge variant="neutral">No runs</Badge>
                    )}
                  </TableCell>
                  <TableCell>
                    {stack.latestRun ? (
                      <span className="flex flex-col gap-0.5">
                        <span className="truncate text-sm">
                          {stack.latestRun.message || "No message"}
                        </span>
                        <span className="text-xs text-muted">
                          {formatInfraRelativeTime(stack.latestRun.createdAt)}
                        </span>
                      </span>
                    ) : (
                      <span className="text-sm text-muted">-</span>
                    )}
                  </TableCell>
                  <TableCell className="font-mono text-sm">
                    {stack.workingDirectory || "/"}
                  </TableCell>
                  <TableCell className="text-sm">{stack.branch || "-"}</TableCell>
                  <TableCell className="text-sm text-muted">{stack.engineLabel}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </Card>
      <CreateStackDialog isOpen={isCreating} onOpenChange={setIsCreating} />
    </div>
  );
};
